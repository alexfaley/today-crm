// архивы-образцы наших скинов (scripts/skin-samples.mjs) собираются из src/skins и public/skins: каждый наш скин
// должен проходить ту же проверку, что «Свой скин» на сервере, иначе образец с промо-сайта не загрузится
import test from 'node:test';
import assert from 'node:assert/strict';
import { OUR_SKINS, readOurSkin } from '../scripts/skin-samples.mjs';

test('наши скины проходят проверку загрузки «Свой скин»', () => {
  for (const id of OUR_SKINS) {
    const { raw } = readOurSkin(id);
    assert.equal(raw.author, 'today agency', id);
    assert.equal(raw.authorUrl, 'https://today-agency.ru', id);
  }
});
