import test from 'node:test';
import assert from 'node:assert/strict';

import { isMeuble } from '../src/lib/annonces-filter.ts';

test('a "non meublé" title is not furnished', () => {
  assert.equal(isMeuble({ meuble: false, libelleType: 'T3', titre: 'Saint Julien 13012 - T3 non meublé traversant climatisé avec terrasse et parking' }), false);
  assert.equal(isMeuble({ meuble: false, libelleType: 'T2', titre: 'T2 non-meublé' }), false);
});

test('furnished titles and the feed flag still count as furnished', () => {
  assert.equal(isMeuble({ meuble: false, libelleType: 'T2', titre: 'T2 meublé, rénové, climatisé avec balcon exposé Sud' }), true);
  assert.equal(isMeuble({ meuble: true, libelleType: 'T3', titre: 'T3 non meublé' }), true);
  assert.equal(isMeuble({ meuble: false, libelleType: 'T3', titre: 'T3 traversant' }), false);
});
