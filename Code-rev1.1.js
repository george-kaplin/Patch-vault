// MAGB Patch Vault Apps Script • rev 1.1
var API_REV = '1.1';
var PATCH_SHEET_NAMES = ['Patch Catalog', 'Patches', 'Catalog'];
var SUGGESTIONS_SHEET_NAME = 'Suggested Updates';
var TRADES_SHEET_NAME = 'Trades';
var PATCH_IMAGES_FOLDER_ID = '1Q6cdN-Puq8mZ2BjhnZGAD6IVNobr7M7E';
var CURATOR_EMAIL = 'david@maghostbusters.com';
var CURATOR_ALERT_EMAILS = ['patches@maghostbusters.com'];
var ALLOWED_CURATOR_EMAILS = ['david@maghostbusters.com', 'avlisdivad39@gmail.com'];
var VAULT_PUBLIC_URL = 'https://george-kaplin.github.io/Patch-vault/';
var GOOGLE_CLIENT_ID = '997755486124-iuoi0cr8smrrtudlopmin2ntdrttc2ho.apps.googleusercontent.com';

var CATALOG_CACHE_PREFIX = 'magb_catalog_v1_';
var CATALOG_CACHE_TTL_SEC = 300; // 5 minutes
var CATALOG_CACHE_CHUNK_SIZE = 90000; // Stay safely under Apps Script's 100 KB per-key limit

function jsonResponse_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function testDriveAccess() {
  var folder = DriveApp.getFolderById(PATCH_IMAGES_FOLDER_ID);
  Logger.log('Connected to folder: ' + folder.getName());
  return folder.getName();
}

function getCachedCatalog_() {
  try {
    var cache = CacheService.getScriptCache();
    var metaRaw = cache.get(CATALOG_CACHE_PREFIX + 'meta');
    if (!metaRaw) return null;
    var meta = JSON.parse(metaRaw);
    if (!meta || !meta.chunks || meta.chunks < 1) return null;
    var keys = [];
    for (var i = 0; i < meta.chunks; i++) {
      keys.push(CATALOG_CACHE_PREFIX + 'chunk_' + i);
    }
    var values = cache.getAll(keys);
    var combined = '';
    for (var j = 0; j < keys.length; j++) {
      if (typeof values[keys[j]] !== 'string') return null;
      combined += values[keys[j]];
    }
    return JSON.parse(combined);
  } catch (err) {
    return null;
  }
}

function setCachedCatalog_(rows) {
  try {
    var jsonStr = JSON.stringify(rows || []);
    var chunks = Math.ceil(jsonStr.length / CATALOG_CACHE_CHUNK_SIZE);
    if (chunks < 1 || chunks > 25) return;
    var cache = CacheService.getScriptCache();
    var toPut = {};
    for (var i = 0; i < chunks; i++) {
      toPut[CATALOG_CACHE_PREFIX + 'chunk_' + i] = jsonStr.slice(
        i * CATALOG_CACHE_CHUNK_SIZE,
        (i + 1) * CATALOG_CACHE_CHUNK_SIZE
      );
    }
    toPut[CATALOG_CACHE_PREFIX + 'meta'] = JSON.stringify({ chunks: chunks, ts: Date.now() });
    cache.putAll(toPut, CATALOG_CACHE_TTL_SEC);
  } catch (err) {
    // Ignore cache write errors so live requests never fail
  }
}

function clearCatalogCache_() {
  try {
    var cache = CacheService.getScriptCache();
    var metaRaw = cache.get(CATALOG_CACHE_PREFIX + 'meta');
    var keys = [CATALOG_CACHE_PREFIX + 'meta'];
    if (metaRaw) {
      var meta = JSON.parse(metaRaw);
      var count = (meta && meta.chunks) ? Number(meta.chunks) : 0;
      for (var i = 0; i < count; i++) {
        keys.push(CATALOG_CACHE_PREFIX + 'chunk_' + i);
      }
    }
    cache.removeAll(keys);
  } catch (err) {
    // Ignore cache clear errors
  }
}

function updateCachedCatalogRow_(sheetRow, updaterFn) {
  try {
    var cached = getCachedCatalog_();
    if (!cached || !cached.length) return false;
    var rowNum = Number(sheetRow);
    var found = false;
    for (var i = 0; i < cached.length; i++) {
      if (Number(cached[i].__sheetRow) === rowNum) {
        updaterFn(cached[i]);
        found = true;
        break;
      }
    }
    if (found) {
      setCachedCatalog_(cached);
      return true;
    }
    return false;
  } catch (err) {
    clearCatalogCache_();
    return false;
  }
}

function appendCachedCatalogRow_(rowObj) {
  try {
    var cached = getCachedCatalog_();
    if (!cached || !cached.length) return false;
    cached.push(rowObj);
    setCachedCatalog_(cached);
    return true;
  } catch (err) {
    clearCatalogCache_();
    return false;
  }
}

function sendCuratorAlertEmail_(subject, bodyText, replyTo) {
  try {
    var recipients = (CURATOR_ALERT_EMAILS && CURATOR_ALERT_EMAILS.length)
      ? CURATOR_ALERT_EMAILS.join(',')
      : CURATOR_EMAIL;
    var opts = {};
    if (replyTo && String(replyTo).indexOf('@') !== -1) {
      opts.replyTo = String(replyTo).trim();
    }
    MailApp.sendEmail(recipients, subject, bodyText, opts);
    return true;
  } catch (mailErr) {
    // Never fail saving the submission row due to mail quota or transient error
    Logger.log('Curator alert email failed: ' + (mailErr && mailErr.message ? mailErr.message : String(mailErr)));
    return false;
  }
}

function withScriptLock_(fn) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return jsonResponse_({ ok: false, error: 'Server is busy processing another update. Please try again in a moment.' });
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function isAllowedCurator_(email) {
  var clean = String(email || '').trim().toLowerCase();
  if (!clean) return false;
  if (clean === String(CURATOR_EMAIL || '').trim().toLowerCase()) return true;
  for (var i = 0; i < ALLOWED_CURATOR_EMAILS.length; i++) {
    if (clean === String(ALLOWED_CURATOR_EMAILS[i] || '').trim().toLowerCase()) return true;
  }
  return false;
}

function verifyCuratorRequest_(payload) {
  var idToken = String((payload && payload.idToken) || '').trim();
  if (!idToken) {
    return { ok: false, error: 'Missing Google ID token. Please sign out and sign back in.' };
  }
  try {
    var resp = UrlFetchApp.fetch(
      'https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken),
      { muteHttpExceptions: true }
    );
    if (resp.getResponseCode() !== 200) {
      return { ok: false, error: 'Google sign-in session expired or invalid. Please sign in again.' };
    }
    var claims = JSON.parse(resp.getContentText() || '{}');
    var aud = String(claims.aud || '').trim();
    var email = String(claims.email || '').trim().toLowerCase();
    var verified = claims.email_verified === true || String(claims.email_verified).toLowerCase() === 'true';
    var exp = Number(claims.exp || 0);
    var nowSec = Math.floor(Date.now() / 1000);

    if (aud !== GOOGLE_CLIENT_ID) {
      return { ok: false, error: 'Invalid OAuth client audience.' };
    }
    if (!verified || !isAllowedCurator_(email)) {
      return { ok: false, error: 'Unauthorized curator account.' };
    }
    if (exp && exp < nowSec) {
      return { ok: false, error: 'Google sign-in token expired. Please sign in again.' };
    }
    return { ok: true, email: email };
  } catch (err) {
    return { ok: false, error: 'Token verification error: ' + (err && err.message ? err.message : String(err)) };
  }
}

function getPatchSheet_(ss) {
  for (var i = 0; i < PATCH_SHEET_NAMES.length; i++) {
    var sh = ss.getSheetByName(PATCH_SHEET_NAMES[i]);
    if (sh) return sh;
  }
  return ss.getSheets()[0];
}

function ensureColumn_(sheet, colTitle) {
  var lastCol = Math.max(sheet.getLastColumn(), 1);
  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function(h) {
    return String(h || '').trim();
  });
  var idx = -1;
  for (var i = 0; i < headers.length; i++) {
    if (headers[i].toLowerCase() === colTitle.toLowerCase()) {
      idx = i;
      break;
    }
  }
  if (idx === -1) {
    idx = lastCol;
    sheet.getRange(1, idx + 1).setValue(colTitle);
  }
  return idx + 1;
}

function ensureStandardCatalogColumns_(sheet) {
  var standard = [
    'Title', 'Franchise', 'City', 'State', 'Country', 'Category',
    'Year', 'Dimensions', 'Construction', 'Designed By', 'Produced By',
    'Image URL', 'Description', 'Keywords', 'Directory URL', 'Hearts',
    'Open to Trade', 'Trade Contact'
  ];
  for (var i = 0; i < standard.length; i++) {
    ensureColumn_(sheet, standard[i]);
  }
}

function ensureHeartsColumn_(sheet) {
  var colNum = ensureColumn_(sheet, 'Hearts');
  var lastRow = sheet.getLastRow();
  if (lastRow >= 2) {
    var vals = sheet.getRange(2, colNum, lastRow - 1, 1).getValues();
    var changed = false;
    for (var r = 0; r < vals.length; r++) {
      var num = Number(vals[r][0]);
      if (vals[r][0] === '' || vals[r][0] === null || isNaN(num)) {
        vals[r][0] = 0;
        changed = true;
      } else {
        vals[r][0] = num;
      }
    }
    if (changed) {
      sheet.getRange(2, colNum, lastRow - 1, 1).setValues(vals);
    }
  }
  return colNum;
}

function ensureQueueSheet_(ss, name, headers) {
  var sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    sh.setFrozenRows(1);
  } else {
    for (var i = 0; i < headers.length; i++) {
      ensureColumn_(sh, headers[i]);
    }
  }
  return sh;
}

function getSuggestionHeaders_() {
  return [
    'ID', 'Status', 'Submitted At', 'Sheet Row', 'Patch Title',
    'Proposed Franchise', 'Proposed Category', 'Proposed City',
    'Proposed State', 'Proposed Country', 'Notes', 'Submitter Name',
    'Open to Trade', 'Trade Contact', 'Submission Type', 'Image URL',
    'Proposed Designed By', 'Proposed Produced By'
  ];
}

function saveBase64Image_(base64Data, fileName, mimeType) {
  var folder = DriveApp.getFolderById(PATCH_IMAGES_FOLDER_ID);
  var cleanBase64 = String(base64Data || '').replace(/^data:[^;]+;base64,/, '');
  var bytes = Utilities.base64Decode(cleanBase64);
  var blob = Utilities.newBlob(bytes, mimeType || 'image/jpeg', fileName || ('patch_' + Date.now() + '.jpg'));
  var file = folder.createFile(blob);
  try {
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  } catch (shareErr) {
    // Ignore sharing restriction errors so upload still succeeds
  }
  return {
    fileId: file.getId(),
    viewUrl: 'https://lh3.googleusercontent.com/d/' + file.getId() + '=w1000'
  };
}

function appendCatalogRow_(sh, rowData, imageUrl) {
  ensureStandardCatalogColumns_(sh);
  ensureHeartsColumn_(sh);
  var lastCol = Math.max(sh.getLastColumn(), 1);
  var headers = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  var newRow = [];
  for (var n = 0; n < lastCol; n++) {
    newRow.push('');
  }
  var keys = Object.keys(rowData || {});
  for (var cIdx = 0; cIdx < headers.length; cIdx++) {
    var colLow = String(headers[cIdx] || '').trim().toLowerCase();
    if (colLow === 'image url' || colLow === 'image_url' || colLow === 'image' || colLow === 'url') {
      newRow[cIdx] = imageUrl || rowData['Image URL'] || '';
    } else if (colLow === 'hearts') {
      newRow[cIdx] = 0;
    } else {
      for (var rk = 0; rk < keys.length; rk++) {
        if (String(keys[rk]).trim().toLowerCase() === colLow) {
          newRow[cIdx] = rowData[keys[rk]];
          break;
        }
      }
    }
  }
  sh.appendRow(newRow);
  return sh.getLastRow();
}

function resolveQueueItem_(ss, sheetName, queueRow, itemId) {
  var targetName = (sheetName === 'Trades') ? TRADES_SHEET_NAME : SUGGESTIONS_SHEET_NAME;
  var sh = ss.getSheetByName(targetName);
  if (!sh || sh.getLastRow() < 2) return false;
  var statusCol = ensureColumn_(sh, 'Status');
  var rowNum = Number(queueRow);
  if (rowNum >= 2 && rowNum <= sh.getLastRow()) {
    if (!itemId || String(sh.getRange(rowNum, 1).getValue() || '') === String(itemId)) {
      sh.getRange(rowNum, statusCol).setValue('Resolved');
      return true;
    }
  }
  if (itemId) {
    var ids = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
    for (var i = 0; i < ids.length; i++) {
      if (String(ids[i][0] || '') === String(itemId)) {
        sh.getRange(i + 2, statusCol).setValue('Resolved');
        return true;
      }
    }
  }
  return false;
}

function readAllHearts_(sh) {
  var heartsCol = ensureHeartsColumn_(sh);
  var lastRow = sh.getLastRow();
  var hearts = {};
  if (lastRow >= 2) {
    var vals = sh.getRange(2, heartsCol, lastRow - 1, 1).getValues();
    for (var i = 0; i < vals.length; i++) {
      hearts['row_' + (i + 2)] = Number(vals[i][0] || 0);
    }
  }
  return hearts;
}

function readLiveCatalogRows_(sh) {
  var cached = getCachedCatalog_();
  if (cached && cached.length > 0) {
    return cached;
  }
  var lastRow = sh.getLastRow();
  var lastCol = sh.getLastColumn();
  if (lastRow < 2 || lastCol < 1) return [];
  var data = sh.getRange(1, 1, lastRow, lastCol).getValues();
  var headers = data[0].map(function(h) {
    return String(h || '').trim();
  });
  var rows = [];
  for (var r = 1; r < data.length; r++) {
    var obj = { __sheetRow: r + 1 };
    for (var c = 0; c < headers.length; c++) {
      if (headers[c]) {
        obj[headers[c]] = (data[r][c] === null || data[r][c] === undefined) ? '' : String(data[r][c]);
      }
    }
    rows.push(obj);
  }
  setCachedCatalog_(rows);
  return rows;
}

function doGet(e) {
  try {
    var action = (e && e.parameter && e.parameter.action) ? String(e.parameter.action) : 'status';
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sh = getPatchSheet_(ss);
    if (action === 'getCatalog') {
      return jsonResponse_({ ok: true, rows: readLiveCatalogRows_(sh) });
    }
    if (action === 'getHearts') {
      return jsonResponse_({ ok: true, hearts: readAllHearts_(sh) });
    }
    return jsonResponse_({ ok: true, service: 'MAGB Patch Vault API rev ' + API_REV, rev: API_REV });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}

function doPost(e) {
  try {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : '{}';
    var payload = JSON.parse(raw);
    var action = String(payload.action || '');
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sh = getPatchSheet_(ss);

    if (action === 'getCatalog') {
      return jsonResponse_({ ok: true, rows: readLiveCatalogRows_(sh) });
    }

    if (action === 'getHearts') {
      return jsonResponse_({ ok: true, hearts: readAllHearts_(sh) });
    }

    if (action === 'toggleHeart') {
      return withScriptLock_(function() {
        var sheetRow = Number(payload.sheetRow);
        var delta = Number(payload.delta) < 0 ? -1 : 1;
        if (!sheetRow || sheetRow < 2 || sheetRow > sh.getLastRow()) {
          return jsonResponse_({ ok: false, error: 'Invalid sheetRow' });
        }
        var heartsCol = ensureHeartsColumn_(sh);
        var cell = sh.getRange(sheetRow, heartsCol);
        var current = Number(cell.getValue() || 0);
        var nextVal = Math.max(0, current + delta);
        cell.setValue(nextVal);
        updateCachedCatalogRow_(sheetRow, function(obj) {
          obj['Hearts'] = String(nextVal);
        });
        return jsonResponse_({ ok: true, sheetRow: sheetRow, globalHearts: nextVal });
      });
    }

    if (action === 'submitSuggestion') {
      return withScriptLock_(function() {
        var sugSh = ensureQueueSheet_(ss, SUGGESTIONS_SHEET_NAME, getSuggestionHeaders_());
        var s = payload.suggestion || {};
        var sugId = s.id || ('SUG-' + Utilities.getUuid().slice(0, 8).toUpperCase());
        var attachedUrl = '';
        if (s.base64Data) {
          var uploadedSug = saveBase64Image_(s.base64Data, s.fileName, s.mimeType);
          attachedUrl = uploadedSug.viewUrl;
        }
        sugSh.appendRow([
          sugId, 'Pending', new Date().toISOString(), s.sheetRow || '',
          s.patchTitle || '', s.proposedFranchise || '', s.proposedCategory || '',
          s.proposedCity || '', s.proposedState || '', s.proposedCountry || '',
          s.notes || '', s.submitterName || 'Visitor',
          s.openToTrade || 'No', s.tradeContact || '',
          s.submissionType || 'update', attachedUrl,
          s.proposedDesignedBy || '', s.proposedProducedBy || ''
        ]);
        var sugSheetUrl = ss.getUrl ? ss.getUrl() : '';
        var sugSubject = '[MAGB Patch Vault] ' + (String(s.submissionType || '').toLowerCase() === 'new_patch' ? 'New Patch Submission: ' : 'Update Request: ') + (s.patchTitle || sugId);
        var sugLines = [
          'A new patch submission has arrived in the MAGB Patch Containment Vault queue.',
          '',
          'ID: ' + sugId,
          'Type: ' + (s.submissionType || 'update'),
          'Patch: ' + (s.patchTitle || '(Untitled)') + (s.sheetRow ? (' (Sheet Row #' + s.sheetRow + ')') : ''),
          'Submitter: ' + (s.submitterName || 'Visitor'),
          (s.proposedFranchise ? ('Proposed Franchise: ' + s.proposedFranchise) : ''),
          (s.proposedCategory ? ('Proposed Category: ' + s.proposedCategory) : ''),
          ([s.proposedCity, s.proposedState, s.proposedCountry].filter(Boolean).length ? ('Proposed Origin: ' + [s.proposedCity, s.proposedState, s.proposedCountry].filter(Boolean).join(', ')) : ''),
          (s.proposedDesignedBy ? ('Proposed Designed By: ' + s.proposedDesignedBy) : ''),
          (s.proposedProducedBy ? ('Proposed Produced By: ' + s.proposedProducedBy) : ''),
          (s.openToTrade ? ('Open to Trade: ' + s.openToTrade + (s.tradeContact ? (' (' + s.tradeContact + ')') : '')) : ''),
          (attachedUrl ? ('Photo URL: ' + attachedUrl) : ''),
          '',
          'Notes:',
          (s.notes || '(No notes provided)'),
          '',
          'Open Vault (Curator Mode): ' + VAULT_PUBLIC_URL,
          (sugSheetUrl ? ('Catalog Sheet: ' + sugSheetUrl) : '')
        ].filter(function(line, idx, arr) { return line !== '' || arr[idx - 1] !== ''; });
        sendCuratorAlertEmail_(sugSubject, sugLines.join('\n'), '');
        return jsonResponse_({ ok: true, id: sugId, imageUrl: attachedUrl });
      });
    }

    if (action === 'submitTrade') {
      return withScriptLock_(function() {
        var trSh = ensureQueueSheet_(ss, TRADES_SHEET_NAME, [
          'ID', 'Status', 'Submitted At', 'Name', 'Email',
          'Franchise', 'Location', 'Patch Offered', 'Notes'
        ]);
        var trdId = 'TRD-' + Utilities.getUuid().slice(0, 8).toUpperCase();
        trSh.appendRow([
          trdId, 'Pending', new Date().toISOString(), payload.name || '',
          payload.email || '', payload.franchise || '', payload.location || '',
          payload.patchOffered || '', payload.notes || ''
        ]);
        var trSheetUrl = ss.getUrl ? ss.getUrl() : '';
        var trSubject = '[MAGB Patch Vault] Trade Request: ' + (payload.name || 'Member') + (payload.patchOffered ? (' — ' + payload.patchOffered) : '');
        var trLines = [
          'A new patch trade request has been submitted in the MAGB Patch Containment Vault.',
          '',
          'ID: ' + trdId,
          'Name: ' + (payload.name || ''),
          'Email: ' + (payload.email || ''),
          'Franchise / Division: ' + (payload.franchise || '(Not specified)'),
          'Location: ' + (payload.location || ''),
          'Patch Offered: ' + (payload.patchOffered || ''),
          '',
          'Notes / Requested Patches:',
          (payload.notes || '(No notes provided)'),
          '',
          'Open Vault (Curator Mode): ' + VAULT_PUBLIC_URL,
          (trSheetUrl ? ('Catalog Sheet: ' + trSheetUrl) : '')
        ];
        sendCuratorAlertEmail_(trSubject, trLines.join('\n'), payload.email || '');
        return jsonResponse_({ ok: true, id: trdId });
      });
    }

    // All actions below require a cryptographically verified Google ID token for an allowed curator
    var auth = verifyCuratorRequest_(payload);
    if (!auth.ok) {
      return jsonResponse_({ ok: false, error: auth.error });
    }

    if (action === 'getQueue') {
      var qSugSh = ensureQueueSheet_(ss, SUGGESTIONS_SHEET_NAME, getSuggestionHeaders_());
      var qTrSh = ensureQueueSheet_(ss, TRADES_SHEET_NAME, [
        'ID', 'Status', 'Submitted At', 'Name', 'Email',
        'Franchise', 'Location', 'Patch Offered', 'Notes'
      ]);
      var suggestions = [];
      if (qSugSh.getLastRow() >= 2) {
        var sCols = Math.max(qSugSh.getLastColumn(), 18);
        var sVals = qSugSh.getRange(2, 1, qSugSh.getLastRow() - 1, sCols).getValues();
        for (var idx = 0; idx < sVals.length; idx++) {
          var r = sVals[idx];
          if (String(r[1] || 'Pending').toLowerCase() !== 'resolved') {
            suggestions.push({
              queueRow: idx + 2, id: r[0], status: r[1], submittedAt: r[2],
              sheetRow: r[3], patchTitle: r[4], proposedFranchise: r[5],
              proposedCategory: r[6], proposedCity: r[7], proposedState: r[8],
              proposedCountry: r[9], notes: r[10], submitterName: r[11],
              openToTrade: r[12] || '', tradeContact: r[13] || '',
              submissionType: r[14] || 'update', imageUrl: r[15] || '',
              proposedDesignedBy: r[16] || '', proposedProducedBy: r[17] || ''
            });
          }
        }
      }
      var trades = [];
      if (qTrSh.getLastRow() >= 2) {
        var tVals = qTrSh.getRange(2, 1, qTrSh.getLastRow() - 1, 9).getValues();
        for (var tIdx = 0; tIdx < tVals.length; tIdx++) {
          var tr = tVals[tIdx];
          if (String(tr[1] || 'Pending').toLowerCase() !== 'resolved') {
            trades.push({
              queueRow: tIdx + 2, id: tr[0], status: tr[1], submittedAt: tr[2],
              name: tr[3], email: tr[4], franchise: tr[5],
              location: tr[6], patchOffered: tr[7], notes: tr[8]
            });
          }
        }
      }
      return jsonResponse_({ ok: true, suggestions: suggestions, trades: trades });
    }

    if (action === 'resolveQueueItem') {
      return withScriptLock_(function() {
        var resolved = resolveQueueItem_(ss, payload.sheetName, payload.queueRow, payload.itemId);
        return jsonResponse_({ ok: resolved, resolved: resolved });
      });
    }

    if (action === 'approveNewPatch') {
      return withScriptLock_(function() {
        var patchData = payload.patch || {};
        var newRowIndex = appendCatalogRow_(sh, patchData, patchData['Image URL'] || '');
        resolveQueueItem_(ss, SUGGESTIONS_SHEET_NAME, payload.queueRow, payload.itemId);
        var createdRowObj = { __sheetRow: newRowIndex };
        var pKeys = Object.keys(patchData);
        for (var pk = 0; pk < pKeys.length; pk++) {
          createdRowObj[pKeys[pk]] = String(patchData[pKeys[pk]] || '');
        }
        createdRowObj['Hearts'] = '0';
        appendCachedCatalogRow_(createdRowObj);
        return jsonResponse_({
          ok: true,
          row: newRowIndex,
          imageUrl: patchData['Image URL'] || '',
          patch: createdRowObj
        });
      });
    }

    if (action === 'updateRow') {
      return withScriptLock_(function() {
        var updRow = Number(payload.sheetRow);
        if (!updRow || updRow < 2 || updRow > sh.getLastRow()) {
          return jsonResponse_({ ok: false, error: 'Invalid sheetRow' });
        }
        ensureStandardCatalogColumns_(sh);
        var updLastCol = Math.max(sh.getLastColumn(), 1);
        var updHeaders = sh.getRange(1, 1, 1, updLastCol).getValues()[0];
        var updates = payload.updates || {};
        var updateKeys = Object.keys(updates);
        for (var u = 0; u < updateKeys.length; u++) {
          var key = updateKeys[u];
          for (var hIdx = 0; hIdx < updHeaders.length; hIdx++) {
            if (String(updHeaders[hIdx] || '').trim().toLowerCase() === String(key).trim().toLowerCase()) {
              sh.getRange(updRow, hIdx + 1).setValue(updates[key]);
              break;
            }
          }
        }
        var newImageUrl = '';
        if (payload.replaceBase64Data) {
          var uploaded = saveBase64Image_(payload.replaceBase64Data, payload.replaceFileName, payload.replaceMimeType);
          newImageUrl = uploaded.viewUrl;
        } else if (payload.replaceImageUrl) {
          newImageUrl = String(payload.replaceImageUrl).trim();
        }
        if (newImageUrl) {
          for (var imgIdx = 0; imgIdx < updHeaders.length; imgIdx++) {
            var low = String(updHeaders[imgIdx] || '').trim().toLowerCase();
            if (low === 'image url' || low === 'image_url' || low === 'image' || low === 'url') {
              sh.getRange(updRow, imgIdx + 1).setValue(newImageUrl);
              break;
            }
          }
        }
        var updatedCached = updateCachedCatalogRow_(updRow, function(obj) {
          for (var uk = 0; uk < updateKeys.length; uk++) {
            obj[updateKeys[uk]] = String(updates[updateKeys[uk]] === undefined || updates[updateKeys[uk]] === null ? '' : updates[updateKeys[uk]]);
          }
          if (newImageUrl) {
            obj['Image URL'] = newImageUrl;
          }
        });
        if (!updatedCached) {
          clearCatalogCache_();
        }
        var resolvedQueue = false;
        if (payload.resolveQueue && (payload.resolveQueue.queueRow || payload.resolveQueue.itemId)) {
          resolvedQueue = resolveQueueItem_(
            ss,
            payload.resolveQueue.sheetName || SUGGESTIONS_SHEET_NAME,
            payload.resolveQueue.queueRow,
            payload.resolveQueue.itemId
          );
        }
        return jsonResponse_({ ok: true, sheetRow: updRow, imageUrl: newImageUrl, resolvedQueue: resolvedQueue });
      });
    }

    if (action === 'uploadPatch') {
      return withScriptLock_(function() {
        var upResult = saveBase64Image_(payload.base64Data, payload.fileName, payload.mimeType);
        var rowIndex = appendCatalogRow_(sh, payload.row || {}, upResult.viewUrl);
        clearCatalogCache_();
        return jsonResponse_({ ok: true, row: rowIndex, imageUrl: upResult.viewUrl });
      });
    }

    return jsonResponse_({ ok: false, error: 'Unknown action: ' + action });
  } catch (err) {
    return jsonResponse_({ ok: false, error: err && err.message ? err.message : String(err) });
  }
}
