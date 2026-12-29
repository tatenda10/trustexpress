import test from 'node:test';
import assert from 'node:assert/strict';
import { zoneKey, nextMultiplier, pricedFare } from '../lib/zone-fare.js';

const busy = { requests: 12, available: 1, waiting: 10, accepted: 1, missed: 20, pickupMinutes: 15, historical: 8 };

test('demand grows and decays by at most five points per cycle', () => {
  let price = 1;
  for (let cycle = 0; cycle < 15; cycle++) {
    price = nextMultiplier(price, busy);
    assert.equal(price, Math.min(150, 105 + cycle * 5) / 100);
  }
  for (let cycle = 0; cycle < 15; cycle++) {
    price = nextMultiplier(price, { ...busy, requests: 0, waiting: 0 });
    assert.equal(price, Math.max(100, 145 - cycle * 5) / 100);
  }
});

test('small samples give fractional changes and abundant supply removes pressure', () => {
  assert.equal(nextMultiplier(1, { ...busy, requests: 1, available: 1, waiting: 1,
    missed: 0, historical: 0, pickupMinutes: 2 }), 1.02);
  assert.equal(nextMultiplier(1, { ...busy, available: 25, waiting: 0 }), 1);
});

test('quotes retain cents, base floor and hard cap', () => {
  assert.equal(pricedFare(3, 1.05), 3.15);
  assert.equal(pricedFare(2.4, 1), 3);
  assert.equal(pricedFare(3, 0.5), 3);
  assert.equal(pricedFare(3, 5), 4.5);
});

test('pickup zones are local and invalid coordinates cannot trigger a zone', () => {
  assert.equal(zoneKey({ latitude: -20.151, longitude: 28.581 }), '-404:571');
  assert.equal(zoneKey({ latitude: -20.152, longitude: 28.582 }), '-404:571');
  assert.notEqual(zoneKey({ latitude: -26.2, longitude: 28.04 }), '-404:571');
  assert.equal(zoneKey({ latitude: NaN, longitude: 28 }), null);
});
