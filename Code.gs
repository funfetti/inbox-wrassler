/**
 * Inbox Wrassler: a Gmail sidebar add-on.
 *
 * - Landing page (no email open): your top 20 sender domains in the inbox,
 *   when the numbers were last updated, and a Refresh button.
 * - Open an email: how many inbox conversations are from the sender's domain
 *   (subdomains included), the subdomains seen, and a button to show them.
 * - Every card ends with your favorite labels and how many of their
 *   conversations are still in your inbox. The landing page also has a
 *   collapsible "Inbox by label" list of labels with mail in the inbox.
 *
 * The slow counting happens in a snapshot that's saved once a day (and when
 * you press Refresh), so the sidebar mostly just reads saved numbers.
 * Counts of 500 or more show Gmail's estimate (~N), and a count Gmail
 * couldn't answer shows "?" instead of 0.
 * It only reads From headers and counts. It never reads message bodies and
 * never changes anything in Gmail.
 */

const SAMPLE_SIZE = 250;     // newest inbox emails read to find candidate domains and labels
const CANDIDATES = 40;       // domains that get counted
const TOP_N = 20;            // domains shown on the landing page
const READ_BATCH = 50;       // email reads sent to Gmail at once
const COUNT_BATCH = 10;      // searches sent to Gmail at once (more gets turned away)
const PAGE = 500;            // most conversations Gmail lists per request
const API = 'https://gmail.googleapis.com/gmail/v1/users/me/';

// Gmail's inbox tabs, offered alongside your own labels.
const CATEGORIES = [
  { id: 'CATEGORY_PROMOTIONS', name: 'Promotions tab', search: 'category:promotions' },
  { id: 'CATEGORY_SOCIAL', name: 'Social tab', search: 'category:social' },
  { id: 'CATEGORY_UPDATES', name: 'Updates tab', search: 'category:updates' },
  { id: 'CATEGORY_FORUMS', name: 'Forums tab', search: 'category:forums' },
];

// ---------------------------------------------------------------- cards

// Shown when the sidebar is open but no email is open.
function onHomepage(e) {
  return buildHomeCard();
}

// Runs every time an email is opened.
function onGmailMessageOpen(e) {
  try {
    const senderDomain = getDomain(getFrom(e.gmail.messageId));
    if (!senderDomain) {
      return [messageCard('Couldn\'t read the sender\'s address.')];
    }
    const domain = getBaseDomain(senderDomain);
    const snapshot = loadJson('snapshot');
    // Use the saved count when the domain is in the snapshot; otherwise
    // one live search (a single request, so it stays quick).
    const saved = snapshot && snapshot.counts && snapshot.counts[domain];
    const count = saved
      ? { count: saved[0], approx: !!saved[1], updated: snapshot.updated }
      : countThreads({ q: searchQuery(domain) });
    const subdomains = new Set((snapshot && snapshot.subs && snapshot.subs[domain]) || []);
    subdomains.add(senderDomain);
    return [buildEmailCard(domain, senderDomain, count, Array.from(subdomains).sort(), snapshot)];
  } catch (err) {
    console.error(err);
    return [messageCard('Something went wrong: ' + err.message)];
  }
}

function buildHomeCard() {
  const snapshot = loadJson('snapshot');
  const card = CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle('Inbox Wrassler'));

  const top = CardService.newCardSection().setHeader('Top senders in your inbox');
  if (snapshot && snapshot.top.length) {
    snapshot.top.forEach(d => {
      top.addWidget(CardService.newDecoratedText()
        .setText('<b>' + formatCount(d.count, d.approx) + '</b>  ' + d.domain)
        .setOpenLink(searchLink(searchQuery(d.domain))));
    });
  } else {
    top.addWidget(CardService.newTextParagraph()
      .setText('No numbers yet. Press Refresh to count your inbox.'));
  }
  card.addSection(top);

  const controls = CardService.newCardSection();
  if (snapshot) {
    controls.addWidget(CardService.newTextParagraph()
      .setText('<i>Updated ' + timeAgo(snapshot.updated) + '</i>'));
  }
  controls.addWidget(CardService.newButtonSet()
    .addButton(CardService.newTextButton()
      .setText('Refresh')
      .setOnClickAction(CardService.newAction().setFunctionName('onRefresh')))
    .addButton(CardService.newTextButton()
      .setText('Pick favorites')
      .setOnClickAction(CardService.newAction().setFunctionName('onOpenSettings'))));
  card.addSection(controls);

  addFavoritesSection(card, snapshot);
  addLabelsSection(card, snapshot);
  return card.build();
}

// count is {count, approx, updated?}: updated is set when it came from the snapshot.
function buildEmailCard(domain, senderDomain, count, subdomains, snapshot) {
  const noun = count.count === 1 && !count.approx ? 'conversation' : 'conversations';
  const section = CardService.newCardSection()
    .addWidget(CardService.newTextParagraph()
      .setText('<b>' + formatCount(count.count, count.approx) + '</b> ' + noun + ' from <b>' + domain +
        '</b> in your inbox, including subdomains'));
  if (count.updated) {
    section.addWidget(CardService.newTextParagraph()
      .setText('<i>Counted ' + timeAgo(count.updated) + '</i>'));
  }
  section.addWidget(CardService.newTextButton()
    .setText('Show them')
    .setOpenLink(searchLink(searchQuery(domain))));

  if (senderDomain !== domain) {
    section.addWidget(CardService.newTextParagraph()
      .setText('This email came from ' + senderDomain + '.'));
  }

  const card = CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle(domain))
    .addSection(section)
    .addSection(CardService.newCardSection()
      .setHeader('Domains covered')
      .addWidget(CardService.newTextParagraph().setText(subdomains.join('<br>'))));

  addFavoritesSection(card, snapshot);
  return card.build();
}

// Adds "Favorites" to the bottom of a card, using the saved counts.
function addFavoritesSection(card, snapshot) {
  const favorites = loadJson('favorites') || [];
  if (!favorites.length) return;
  const saved = {};
  ((snapshot && snapshot.labels) || []).forEach(l => saved[l.id] = l);

  const section = CardService.newCardSection().setHeader('Favorites (in inbox)');
  favorites.forEach(f => {
    const count = f.id in saved ? formatCount(saved[f.id].count, saved[f.id].approx) : '–';
    section.addWidget(CardService.newDecoratedText()
      .setText('<b>' + count + '</b>  ' + f.name)
      .setOpenLink(searchLink('in:inbox ' + labelSearch(f))));
  });
  card.addSection(section);
}

// Adds a collapsible "Inbox by label" list: your own labels with anything
// in the inbox (among those the snapshot counted). Inbox tabs are left out, biggest first. Uses the saved counts.
function addLabelsSection(card, snapshot) {
  const labels = ((snapshot && snapshot.labels) || [])
    .filter(l => l.name && l.count !== 0 && !isCategory(l))
    .sort((a, b) => (b.count === null ? -1 : b.count) - (a.count === null ? -1 : a.count));
  if (!labels.length) return;

  const section = CardService.newCardSection()
    .setHeader('Inbox by label')
    .setCollapsible(true);
  labels.forEach(l => {
    section.addWidget(CardService.newDecoratedText()
      .setText('<b>' + formatCount(l.count, l.approx) + '</b>  ' + l.name)
      .setOpenLink(searchLink('in:inbox ' + labelSearch(l))));
  });
  card.addSection(section);
}

function buildSettingsCard() {
  const chosen = new Set((loadJson('favorites') || []).map(f => f.id));
  const input = CardService.newSelectionInput()
    .setType(CardService.SelectionInputType.CHECK_BOX)
    .setFieldName('favorites')
    .setTitle('Show these at the bottom of every card');
  allLabels().forEach(l => input.addItem(l.name, l.id, chosen.has(l.id)));

  return CardService.newCardBuilder()
    .setHeader(CardService.newCardHeader().setTitle('Favorite labels'))
    .addSection(CardService.newCardSection()
      .addWidget(input)
      .addWidget(CardService.newTextButton()
        .setText('Save')
        .setOnClickAction(CardService.newAction().setFunctionName('onSaveSettings'))))
    .build();
}

function messageCard(text) {
  return CardService.newCardBuilder()
    .addSection(CardService.newCardSection()
      .addWidget(CardService.newTextParagraph().setText(text)))
    .build();
}

// ---------------------------------------------------------------- buttons

// Gmail allows each person a fixed amount of API use per minute, so a
// second press within a minute just shows the numbers already saved.
const REFRESH_COOLDOWN_MS = 60 * 1000;

function onRefresh(e) {
  const snapshot = loadJson('snapshot');
  if (snapshot && Date.now() - snapshot.updated < REFRESH_COOLDOWN_MS) {
    return notify('Just updated. Try again in a minute.');
  }
  try {
    buildSnapshot();
  } catch (err) {
    console.error(err);
    const tooFast = /quota|rate limit/i.test(err.message);
    return notify(tooFast
      ? 'Gmail says slow down. Try Refresh again in a minute.'
      : 'Refresh failed: ' + err.message);
  }
  return updateCard(buildHomeCard());
}

function notify(text) {
  return CardService.newActionResponseBuilder()
    .setNotification(CardService.newNotification().setText(text))
    .build();
}

function onOpenSettings(e) {
  return CardService.newActionResponseBuilder()
    .setNavigation(CardService.newNavigation().pushCard(buildSettingsCard()))
    .build();
}

function onSaveSettings(e) {
  const input = e.commonEventObject.formInputs && e.commonEventObject.formInputs.favorites;
  const ids = new Set(input ? input.stringInputs.value : []);
  const favorites = allLabels().filter(l => ids.has(l.id));
  saveJson('favorites', favorites);

  // Count only favorites the snapshot doesn't have yet (usually none or a few).
  const snapshot = loadJson('snapshot');
  if (snapshot) {
    const have = new Set((snapshot.labels || []).filter(l => l.name).map(l => l.id));
    const missing = favorites.filter(f => !have.has(f.id));
    if (missing.length) {
      const counts = countThreadsMany(missing.map(f => ({ labelIds: ['INBOX', f.id] })));
      snapshot.labels = (snapshot.labels || []).filter(l => l.name).concat(missing.map((f, i) =>
        ({ id: f.id, name: f.name, count: counts[i].count, approx: counts[i].approx })));
      saveJson('snapshot', snapshot);
    }
  }
  return CardService.newActionResponseBuilder()
    .setNavigation(CardService.newNavigation().popToRoot().updateCard(buildHomeCard()))
    .build();
}

function updateCard(card) {
  return CardService.newActionResponseBuilder()
    .setNavigation(CardService.newNavigation().updateCard(card))
    .build();
}

// ---------------------------------------------------------------- snapshot

// Run this once from the script editor. It sets up the daily update (6am)
// and makes the first snapshot.
function setUpDailyUpdate() {
  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'dailyUpdate')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('dailyUpdate').timeBased().everyDays(1).atHour(6).create();
  buildSnapshot();
  console.log('Daily update set for 6am. First snapshot saved.');
}

function dailyUpdate() {
  buildSnapshot();
}

// Finds the top domains in the inbox and saves them with subdomains and
// inbox counts for labels.
//  1. Read the sender and labels of the newest inbox emails to find
//     candidate domains and the labels in use.
//  2. Count conversations for the most common candidates, the labels seen,
//     and your favorites, one request each (exact under 500, Gmail's
//     estimate above).
// Rough Gmail cost: 5 units per email read, 10 per count, out of about
// 15,000 per minute per person.
function buildSnapshot() {
  const me = Gmail.Users.getProfile('me').emailAddress.toLowerCase();
  const messages = listInboxMessages(SAMPLE_SIZE);
  const responses = gmailFetchAll(messages.map(m =>
    'messages/' + m.id + '?format=metadata&metadataHeaders=From&fields=labelIds,payload/headers'), READ_BATCH);

  const sample = {};   // base domain -> {threads: Set, subs: Set}
  const seenLabels = new Set();
  responses.forEach((r, i) => {
    if (!r) return;
    (r.labelIds || []).forEach(id => seenLabels.add(id));
    const header = ((r.payload && r.payload.headers) || []).find(h => h.name.toLowerCase() === 'from');
    const from = header ? header.value : '';
    if (from.toLowerCase().indexOf(me) !== -1) return;   // skip your own replies
    const sub = getDomain(from);
    if (!sub) return;
    const base = getBaseDomain(sub);
    sample[base] = sample[base] || { threads: new Set(), subs: new Set() };
    sample[base].threads.add(messages[i].threadId);
    sample[base].subs.add(sub);
  });

  const candidates = Object.keys(sample)
    .sort((a, b) => sample[b].threads.size - sample[a].threads.size)
    .slice(0, CANDIDATES);
  // Counting every label can blow Gmail's per-minute limit when you have
  // lots of them, so only count your own labels seen in the sample, plus
  // favorites (which can include inbox tabs).
  const favoriteIds = new Set((loadJson('favorites') || []).map(f => f.id));
  const labels = allLabels().filter(l =>
    (seenLabels.has(l.id) && !isCategory(l)) || favoriteIds.has(l.id));
  // Domains and labels go out together so they share the same throttling.
  const results = countThreadsMany(
    candidates.map(d => ({ q: searchQuery(d) }))
      .concat(labels.map(l => ({ labelIds: ['INBOX', l.id] }))));
  const domainCounts = results.slice(0, candidates.length);
  const labelCounts = results.slice(candidates.length);

  const counts = {};   // domain -> [count, 1 if estimated]; read when an email opens
  candidates.forEach((d, i) => {
    if (domainCounts[i].count !== null) counts[d] = [domainCounts[i].count, domainCounts[i].approx ? 1 : 0];
  });
  const top = candidates
    .map((domain, i) => ({ domain: domain, count: domainCounts[i].count, approx: domainCounts[i].approx }))
    .sort((a, b) => (b.count === null ? -1 : b.count) - (a.count === null ? -1 : a.count))
    .slice(0, TOP_N);

  const subs = {};
  Object.keys(sample).forEach(d => subs[d] = Array.from(sample[d].subs).sort());

  saveJson('snapshot', {
    updated: Date.now(),
    top: top,
    counts: counts,
    subs: subs,
    labels: labels.map((l, i) => ({ id: l.id, name: l.name, count: labelCounts[i].count, approx: labelCounts[i].approx })),
  });
}

// Newest inbox emails as [{id, threadId}].
function listInboxMessages(limit) {
  const messages = [];
  let pageToken;
  do {
    const page = Gmail.Users.Messages.list('me', {
      q: 'in:inbox',
      maxResults: Math.min(500, limit - messages.length),
      pageToken: pageToken,
      fields: 'messages(id,threadId),nextPageToken',
    });
    (page.messages || []).forEach(m => messages.push(m));
    pageToken = page.nextPageToken;
  } while (pageToken && messages.length < limit);
  return messages;
}

// ---------------------------------------------------------------- Gmail helpers

// Returns the From header of a message, e.g. "Target <deals@target.com>".
function getFrom(messageId) {
  const msg = Gmail.Users.Messages.get('me', messageId, {
    format: 'metadata',
    metadataHeaders: ['From'],
  });
  const header = (msg.payload.headers || []).find(h => h.name.toLowerCase() === 'from');
  return header ? header.value : '';
}

// Counts conversations matching {q} or {labelIds} with one request.
// Returns {count, approx}: exact under 500, Gmail's estimate (approx: true)
// past that, and count: null if Gmail didn't answer.
function countThreads(params) {
  return countThreadsMany([params])[0];
}

// Same as countThreads for many searches, sent COUNT_BATCH at a time.
function countThreadsMany(paramsList) {
  const pages = gmailFetchAll(paramsList.map(threadListPath), COUNT_BATCH);
  return pages.map(page => {
    if (!page) return { count: null, approx: false };
    const listed = (page.threads || []).length;
    if (!page.nextPageToken) return { count: listed, approx: false };
    return { count: Math.max(page.resultSizeEstimate || 0, listed), approx: true };
  });
}

function threadListPath(params) {
  let path = 'threads?maxResults=' + PAGE + '&fields=' +
    encodeURIComponent('threads/id,nextPageToken,resultSizeEstimate');
  if (params.q) path += '&q=' + encodeURIComponent(params.q);
  (params.labelIds || []).forEach(id => path += '&labelIds=' + encodeURIComponent(id));
  return path;
}

// Sends Gmail API requests in parallel batches of batchSize and returns the
// parsed responses in the same order (null for any that failed). Requests
// Gmail turns away for going too fast are retried after 1, 2, then 4 seconds.
function gmailFetchAll(paths, batchSize) {
  const token = ScriptApp.getOAuthToken();
  const results = new Array(paths.length).fill(null);
  let todo = paths.map((p, i) => i);
  for (let attempt = 0; attempt < 4 && todo.length; attempt++) {
    if (attempt) Utilities.sleep(1000 * Math.pow(2, attempt - 1));
    const retry = [];
    for (let start = 0; start < todo.length; start += batchSize) {
      const batch = todo.slice(start, start + batchSize);
      const responses = UrlFetchApp.fetchAll(batch.map(i => ({
        url: API + paths[i],
        headers: { Authorization: 'Bearer ' + token },
        muteHttpExceptions: true,
      })));
      responses.forEach((r, k) => {
        const code = r.getResponseCode();
        if (code === 200) results[batch[k]] = JSON.parse(r.getContentText());
        else if (code === 429 || code >= 500) retry.push(batch[k]);
        else console.warn('Gmail request failed (' + code + '): ' + paths[batch[k]]);
      });
    }
    todo = retry;
  }
  todo.forEach(i => console.warn('Gmail request gave up after retries: ' + paths[i]));
  return results;
}

// Your own labels plus the inbox tabs, as [{id, name}].
function allLabels() {
  const own = (Gmail.Users.Labels.list('me').labels || [])
    .filter(l => l.type === 'user')
    .map(l => ({ id: l.id, name: l.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return CATEGORIES.map(c => ({ id: c.id, name: c.name })).concat(own);
}

function isCategory(label) {
  return CATEGORIES.some(c => c.id === label.id);
}

// Gmail search for a label: "Presale Codes" -> label:presale-codes
function labelSearch(label) {
  const category = CATEGORIES.find(c => c.id === label.id);
  if (category) return category.search;
  return 'label:' + label.name.toLowerCase().replace(/[\s\/]+/g, '-');
}

// ---------------------------------------------------------------- domains

// "Target <deals@target.com>" -> "target.com"
function getDomain(from) {
  const bracketed = from.match(/<([^>]+)>/);
  const address = (bracketed ? bracketed[1] : from).trim();
  const at = address.lastIndexOf('@');
  if (at === -1) return '';
  return address.slice(at + 1).trim().toLowerCase();
}

// Endings where the real domain is three parts, e.g. target.co.uk.
const TWO_PART_ENDINGS = [
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk',
  'com.au', 'net.au', 'org.au', 'co.nz', 'co.jp', 'co.kr', 'co.in',
  'com.br', 'com.mx', 'com.cn', 'com.sg', 'com.hk', 'co.za',
];

// "email.target.com" -> "target.com", "news.target.co.uk" -> "target.co.uk"
function getBaseDomain(domain) {
  const parts = domain.split('.');
  const lastTwo = parts.slice(-2).join('.');
  const keep = TWO_PART_ENDINGS.includes(lastTwo) ? 3 : 2;
  return parts.slice(-keep).join('.');
}

// Without the @, Gmail matches the domain and any subdomain of it.
function searchQuery(domain) {
  return 'in:inbox from:' + domain;
}

// Opens a Gmail search in a new tab.
function searchLink(query) {
  return CardService.newOpenLink()
    .setUrl('https://mail.google.com/mail/u/0/#search/' + encodeURIComponent(query))
    .setOpenAs(CardService.OpenAs.FULL_SIZE);
}

// ---------------------------------------------------------------- storage

// Built-in storage allows about 9 KB per entry, so longer values are split
// across several entries.
const CHUNK = 4000;

function saveJson(key, value) {
  const text = JSON.stringify(value);
  const parts = {};
  const n = Math.max(1, Math.ceil(text.length / CHUNK));
  for (let i = 0; i < n; i++) parts[key + '_' + i] = text.slice(i * CHUNK, (i + 1) * CHUNK);
  parts[key + '_n'] = String(n);
  PropertiesService.getUserProperties().setProperties(parts);
}

function loadJson(key) {
  const props = PropertiesService.getUserProperties().getProperties();
  const n = Number(props[key + '_n'] || 0);
  if (!n) return null;
  let text = '';
  for (let i = 0; i < n; i++) text += props[key + '_' + i] || '';
  return JSON.parse(text);
}

// 42 -> "42", 2300 estimated -> "~2,300", null (Gmail didn't answer) -> "?"
function formatCount(count, approx) {
  if (count === null || count === undefined) return '?';
  const text = String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return approx ? '~' + text : text;
}

// 1700000000000 -> "3 hours ago"
function timeAgo(ms) {
  const minutes = Math.round((Date.now() - ms) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return minutes + (minutes === 1 ? ' minute ago' : ' minutes ago');
  const hours = Math.round(minutes / 60);
  if (hours < 24) return hours + (hours === 1 ? ' hour ago' : ' hours ago');
  const days = Math.round(hours / 24);
  return days + (days === 1 ? ' day ago' : ' days ago');
}
