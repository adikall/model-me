import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { signedByStripe } from '../../src/billing/stripe.ts';
import { beforeTheCard, dollars, trialEndFor, PLAN, stands, stillOffered, storageOf } from '../../src/billing/terms.ts';
import { inGB, noticeText, reached } from '../../src/quota/notices.ts';

const DAY = 86_400_000;
const MINUTE = 60_000;

test('the terms are the ones the owner set', () => {
  assert.deepEqual(PLAN, { storageBytes: 50e9, prices: { month: 2_900, year: 27_600 }, currency: 'usd', trial: { days: 14, storageBytes: 2e9 } });
  assert.deepEqual((['trialing', 'active', 'past_due', 'unpaid', 'paused', 'canceled', 'incomplete', 'incomplete_expired', null] as const).map(storageOf), [2e9, 50e9, 50e9, null, null, null, null, null, null]);
  assert.deepEqual((['trialing', 'active', 'past_due', 'unpaid', 'paused', 'canceled', 'incomplete', null] as const).map(stands), [true, true, true, true, true, false, true, false]);
  assert.deepEqual([dollars(2_900), dollars(27_600), dollars(3_451), dollars(5)], ['$29', '$276', '$34.51', '$0.05']);
});

test('the end of the trial is one moment everywhere, never less than 14 days after the start, whatever the hour, the zone or a change of clocks', () => {
  // Around midnight in Kiritimati (+14), Sydney, Berlin, UTC and Honolulu (-10), and across the changes of clocks of March and October.
  for (const start of ['2026-12-31T09:59:59.999Z', '2027-02-14T12:59:59Z', '2027-03-13T23:30:00Z', '2027-03-27T22:59:59Z', '2027-10-30T00:00:00Z', '2028-02-28T10:00:00Z']) {
    const now = Date.parse(start);
    const shown = trialEndFor(now);
    assert.equal(shown.getTime() % 1_000, 0, 'to the second, as Stripe takes it');
    // Shown at once, sent after half an hour of reading, the card entered at the last moment the page is open.
    assert.ok(stillOffered(shown, now) && stillOffered(shown, now + 30 * MINUTE), start);
    assert.ok(shown.getTime() - (now + 60 * MINUTE) >= 14 * DAY, start);
    assert.ok(shown.getTime() - now < 14 * DAY + 62 * MINUTE, 'and hardly more');
    assert.ok(!stillOffered(shown, now + 45 * MINUTE), 'too old to keep the 14 days');
    assert.ok(!stillOffered(new Date(shown.getTime() + DAY), now), 'nobody makes their trial longer');
    // The same moment is another day on the calendar of each person, so the page shows it in the reader's own zone and Stripe's page says UTC.
    const days = ['Pacific/Kiritimati', 'Australia/Sydney', 'Europe/Berlin', 'UTC', 'America/New_York', 'Pacific/Honolulu'].map((timeZone) => shown.toLocaleDateString('en-CA', { timeZone }));
    assert.ok(new Set(days).size >= 2, start);
    assert.ok(beforeTheCard('month', shown, 'https://x.test/plan', false).includes(`${shown.toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' })} UTC`));
  }
});

test('what is said before the card: the amount, how often, when and how to cancel', () => {
  const shown = new Date('2027-01-12T10:01:00Z');
  assert.equal(beforeTheCard('month', shown, 'https://x.test/plan', false), 'Nothing is charged now. Cancel before January 12, 2027 at 10:01 AM UTC at https://x.test/plan and you pay nothing. After that your card is charged $29, normally within a few hours, then $29 every month until you cancel.');
  assert.equal(beforeTheCard('year', null, 'https://x.test/plan', false), '$276 is charged now, then $276 every year until you cancel. Cancel at any time at https://x.test/plan: the plan then runs to the end of the time you paid for.');
  assert.equal(beforeTheCard('month', shown, 'https://x.test/plan', true), 'Nothing is charged now. Cancel before January 12, 2027 at 10:01 AM UTC at https://x.test/plan and you pay nothing. After that your card is charged $29 plus any tax, normally within a few hours, then $29 plus any tax every month until you cancel.');
  assert.match(beforeTheCard('year', null, 'https://x.test/plan', true), /^\$276 plus any tax is charged now, then \$276 plus any tax every year until you cancel\./);
  assert.ok(beforeTheCard('year', shown, `https://${'x'.repeat(100)}.test/plan`, true).length < 1_200, 'Stripe takes 1200 characters');
});

test('a message counts only with a signature of exactly these bytes, made with our secret, not long ago', () => {
  const body = Buffer.from('{"id":"evt_1"}');
  const now = 1_800_000_000;
  const sign = (at: number, secret = 'whsec_a', bytes = body): string => createHmac('sha256', secret).update(`${at}.`).update(bytes).digest('hex');
  const good = (header: string | undefined, bytes = body): boolean => signedByStripe(bytes, header, 'whsec_a', now * 1_000);
  assert.ok(good(`t=${now},v1=${sign(now)}`));
  assert.ok(good(`t=${now},v1=${sign(now, 'whsec_old')},v1=${sign(now)},v0=ff`), 'two while the secret is being changed, and one of a kind unknown here');
  assert.ok(good(`t=${now - 300},v1=${sign(now - 300)}`));
  for (const bad of [undefined, '', 't=', `v1=${sign(now)}`, `t=${now}`, `t=${now},v1=`, `t=${now},v0=${sign(now)}`, `t=${now},v1=${sign(now, 'whsec_b')}`, `t=${now - 301},v1=${sign(now - 301)}`, `t=${now + 301},v1=${sign(now + 301)}`, `t=${now - 1},v1=${sign(now)}`, `t=${now},v1=${sign(now).slice(0, 63)}`, `t=${now},v1=${'é'.repeat(64)}`, 'x'.repeat(5_000)]) {
    assert.equal(good(bad), false, bad);
  }
  assert.equal(good(`t=${now},v1=${sign(now)}`, Buffer.from('{"id":"evt_2"}')), false);
});

test('80 and 95 percent are reached to the byte, and nobody is told more than is there', () => {
  const of = (usedBytes: number, limitBytes: number | null = 2e9) => reached({ usedBytes, limitBytes });
  assert.deepEqual([of(1.6e9 - 1), of(1.6e9), of(1.9e9 - 1), of(1.9e9), of(5e9), of(5e9, null)], [null, 80, 80, 95, 95, null]);
  assert.deepEqual([inGB(1_999_999_999), inGB(2e9), inGB(50e9), inGB(49_000_000)], ['1.9 GB', '2 GB', '50 GB', '0 GB']);
  const mail = { percent: 95, usedBytes: 47.5e9, limitBytes: 50e9, planPage: 'https://x.test/plan' };
  assert.deepEqual(noticeText(mail), noticeText(mail), 'sent again it is the same mail');
  assert.match(noticeText(mail).text, /47\.5 GB of 50 GB[\s\S]*last mail about this limit/);
});
