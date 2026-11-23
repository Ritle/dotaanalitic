import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {buildDraftHeroCatalogue} from './draft-hero-profiles.mts';

const [sourcePath, rawPath, ...extra] = process.argv.slice(2);
assert(sourcePath && rawPath && !extra.length, 'Usage: build-draft-hero-catalogue.mts SOURCE.json HEROES.json');
const [metadata, bytes] = await Promise.all([readFile(sourcePath, 'utf8'), readFile(rawPath)]);
const document = JSON.parse(metadata);
const source = document.source ?? document;
assert.equal(createHash('sha256').update(bytes).digest('hex'), source.sha256, 'Hero source SHA-256 mismatch');
const {heroes, ...header} = buildDraftHeroCatalogue(JSON.parse(bytes.toString('utf8')), source);
const headerText = JSON.stringify(header, null, 2).slice(0, -2);
console.log(headerText + ',\n  "heroes": [\n' + heroes.map(hero => '    ' + JSON.stringify(hero)).join(',\n') + '\n  ]\n}');
