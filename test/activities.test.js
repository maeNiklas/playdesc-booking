const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createActivitiesService, activityIdFrom, timeFromActivityId, reactionFromHeader } = require('../src/activities');
const { createConnectionsService } = require('../src/connections');
const { createLinkupClient } = require('../src/linkup');

const idAt = (ms) => (BigInt(ms) << 22n).toString();

test('decodes the time from LinkedIn activity ids', () => {
  const t = Date.UTC(2026, 10, 30, 12, 0, 0);
  const id = idAt(t);
  assert.equal(activityIdFrom(`https://www.linkedin.com/posts/x_y-activity-${id}-TZ0m`), id);
  assert.equal(activityIdFrom(`urn:li:ugcPost:${id}`), id);
  assert.equal(timeFromActivityId(id).getTime(), t);
  assert.equal(timeFromActivityId('123'), null);
  assert.equal(reactionFromHeader('Jane Doe likes this'), 'reaction');
  assert.equal(reactionFromHeader('Jane Doe commented on this'), 'comment');
});

function fakeLinkup() {
  const calls = [];
  const t = Date.now() - 3600e3;
  return {
    calls,
    accountId: 'main',
    async getFeed(acc) {
      calls.push(['feed', acc]);
      return [
        { type: 'regular', actor: { name: 'Sara', profile_url: 'https://www.linkedin.com/in/sara/' }, commentary: 'Hello', url: `https://www.linkedin.com/posts/sara_x-activity-${idAt(t)}-a` },
        { type: 'reshared', reshared: true, actor: { name: 'Johan', profile_url: 'https://www.linkedin.com/in/johan' }, commentary: 'Read this', url: `https://www.linkedin.com/posts/y-activity-${idAt(t - 1000)}-b` },
        { type: 'sponsored', actor: { name: 'Ad', profile_url: 'https://www.linkedin.com/in/ad' }, url: 'u1' },
        { type: 'regular', actor: { name: 'Bolag', profile_url: 'https://www.linkedin.com/company/bolag' }, url: 'u2' },
      ];
    },
    async getProfilePosts(acc, url) {
      calls.push(['posts', acc, url]);
      return [
        { activity_id: idAt(t), shareUrl: `https://www.linkedin.com/posts/sara_x-activity-${idAt(t)}-a`, text: 'Hello', actor_name: 'Sara', actor_profile_url: url, created_time: Math.floor(t / 1000) },
        { activity_id: idAt(t - 5000), shareUrl: 'https://www.linkedin.com/posts/other', text: "Someone else's post", actor_name: 'Erik', activity_header: 'Sara likes this' },
      ];
    },
    async getProfileComments(acc, url) {
      calls.push(['comments', acc, url]);
      return [{ comment_urn: 'urn:li:comment:(ugcPost:1,2)', comment_content: 'Grattis!', created_time: t, commenter: { name: 'Sara', profile_url: url }, post: { url: 'p', content: 'Nytt jobb', author: { name: 'Erik' } } }];
    },
    async getProfileReactions(acc, url) {
      calls.push(['reactions', acc, url]);
      return [{ reaction_id: 'r1', reaction_type: 'CELEBRATE', reaction_time_days: 2, reactor: { name: 'Sara', profile_url: url }, post: { url: 'p2', content: 'Investering', author: { name: 'Ida' } } }];
    },
  };
}

test('feed: skips ads and company pages, sets the time and does not duplicate', async () => {
  const db = await openDb();
  const linkup = fakeLinkup();
  const svc = createActivitiesService({ db, linkup, log: () => {} });
  let r = await svc.syncFeeds([{ id: 'a1', name: 'Niklas' }]);
  assert.equal(r[0].added, 2);
  r = await svc.syncFeeds([{ id: 'a1', name: 'Niklas' }]);
  assert.equal(r[0].added, 0);
  // ifStale: does not fetch again right away
  linkup.calls.length = 0;
  await svc.syncFeeds([{ id: 'a1', name: 'Niklas' }], { ifStale: true });
  assert.equal(linkup.calls.length, 0);
  const items = await svc.timeline();
  assert.deepEqual(items.map((i) => i.kind).sort(), ['post', 'reshare']);
  const post = items.find((i) => i.kind === 'post');
  assert.equal(post.actor_profile_url, 'https://www.linkedin.com/in/sara');
  assert.ok(Math.abs(new Date(post.at).getTime() - (Date.now() - 3600e3)) < 5000);
});

test('watched contact: post, like, comment and reaction – the same post as in the feed shows once', async () => {
  const db = await openDb();
  const linkup = fakeLinkup();
  const svc = createActivitiesService({ db, linkup, log: () => {} });
  await svc.syncFeeds([{ id: 'a1', name: 'Niklas' }]);
  assert.equal(await svc.addWatched([{ profile_url: 'linkedin.com/in/sara', name: 'Sara' }]), 1);
  assert.equal(await svc.addWatched([{ profile_url: 'https://www.linkedin.com/in/sara/' }]), 0, 'no duplicate');
  const r = await svc.scanWatched();
  assert.equal(r.scanned, 1);
  assert.equal(r.remaining, 0);
  assert.equal(r.added, 3); // the post already came from the feed
  assert.deepEqual(linkup.calls.filter((c) => c[0] !== 'feed').map((c) => c[1]), ['main', 'main', 'main']);
  const items = await svc.timeline();
  const kinds = items.map((i) => i.kind).sort();
  assert.deepEqual(kinds, ['comment', 'post', 'reaction', 'reaction', 'reshare']);
  const reaction = items.find((i) => i.reaction_type === 'CELEBRATE');
  assert.equal(reaction.approx, true);
  assert.equal(reaction.post_author_name, 'Ida');
  assert.equal(items.find((i) => i.kind === 'comment').text, 'Grattis!');
  assert.equal(items.find((i) => i.kind === 'post').watched, true);
  // Within a day the contact is not fetched again
  linkup.calls.length = 0;
  assert.equal((await svc.scanWatched()).scanned, 0);
  assert.equal(linkup.calls.length, 0);
  // Filter by type
  assert.equal((await svc.timeline({ kind: 'comment' })).length, 1);
});

test('an error in part of the fetch is saved but the rest comes in', async () => {
  const db = await openDb();
  const linkup = fakeLinkup();
  linkup.getProfileReactions = async () => { throw new Error('Rate limit'); };
  const svc = createActivitiesService({ db, linkup, log: () => {} });
  await svc.addWatched([{ profile_url: 'https://www.linkedin.com/in/sara', name: 'Sara' }]);
  const r = await svc.scanWatched();
  assert.equal(r.added, 3);
  const { watched } = await svc.listWatched();
  assert.match(watched[0].last_error, /Partial: reactions: Rate limit/);
});

test('auto-watch of new contacts and combined timeline', async () => {
  const db = await openDb();
  const linkup = fakeLinkup();
  const lists = { a1: [{ name: 'Old', profile_url: 'https://www.linkedin.com/in/old' }] };
  linkup.listAccounts = async () => ({ items: [{ account_id: 'a1', account_name: 'Niklas', platform: 'linkedin', status: 'connected' }] });
  linkup.listConnections = async (id) => ({ connections: lists[id], hasMore: false });
  const svc = createActivitiesService({ db, linkup, log: () => {} });
  const conns = createConnectionsService({ db, linkup, onNewContacts: (ids) => svc.onNewContacts(ids), log: () => {} });
  await conns.syncAll();
  await svc.setAutoWatch(true);
  lists.a1 = [{ name: 'New Person', profile_url: 'https://www.linkedin.com/in/new-person', job_title: 'CEO' }, ...lists.a1];
  await conns.syncAll();
  const { watched, autoWatch } = await svc.listWatched();
  assert.equal(autoWatch, true);
  assert.deepEqual(watched.map((w) => [w.name, w.auto]), [['New Person', true]]);
  const tl = await svc.timeline();
  assert.equal(tl[0].kind, 'new_contact');
  assert.equal(tl[0].watched, true);
});

test('the client calls the right actions', async () => {
  const sent = [];
  const fetchImpl = async (url, init) => {
    sent.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ success: true, data: { Feed: [1], posts: [2], comments: [3], reactions: [4] } }) };
  };
  const c = createLinkupClient({ apiKey: 'k', accountId: 'acc', fetchImpl });
  assert.deepEqual(await c.getFeed('a1', { count: 30 }), [1]);
  assert.deepEqual(await c.getProfilePosts('a1', 'u', { count: 10 }), [2]);
  assert.deepEqual(await c.getProfileComments('a1', 'u', { count: 10 }), [3]);
  assert.deepEqual(await c.getProfileReactions('a1', 'u', { count: 10 }), [4]);
  assert.deepEqual(sent.map((s) => [s.url.split('/v2/')[1], s.body.action, s.body.account_id]),
    [['content', 'get_feed', 'a1'], ['profiles', 'get_posts', 'a1'], ['profiles', 'get_comments', 'a1'], ['profiles', 'get_reactions', 'a1']]);
  assert.equal(sent[1].body.params.include_reshares, true);
});
