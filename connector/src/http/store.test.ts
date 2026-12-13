import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonStore } from './store.js';

type Data = { items: string[] };
const empty = (): Data => ({ items: [] });

describe('JsonStore', () => {
  let dir: string;
  beforeEach(() => {
    dir = join(mkdtempSync(join(tmpdir(), 'store-')), 'data');
  });

  it('returns the empty value when the file is missing', () => {
    expect(new JsonStore<Data>(dir, 'a.json', empty).read()).toEqual({
      items: [],
    });
  });

  it('persists updates across instances', () => {
    new JsonStore<Data>(dir, 'a.json', empty).update((d) => {
      d.items.push('x');
    });
    expect(new JsonStore<Data>(dir, 'a.json', empty).read().items).toEqual([
      'x',
    ]);
  });

  it('writes files with mode 0600 inside a 0700 directory', () => {
    new JsonStore<Data>(dir, 'a.json', empty).update((d) => {
      d.items.push('x');
    });
    expect(statSync(join(dir, 'a.json')).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('refuses to load a corrupt file', () => {
    new JsonStore<Data>(dir, 'clients.json', empty).update(() => {});
    writeFileSync(join(dir, 'clients.json'), '{nope');
    expect(() =>
      new JsonStore<Data>(dir, 'clients.json', empty).read(),
    ).toThrow(/clients\.json/);
  });

  it('sees changes written by another instance when cache is off', () => {
    const server = new JsonStore<Data>(dir, 'a.json', empty, { cache: false });
    expect(server.read().items).toEqual([]);
    new JsonStore<Data>(dir, 'a.json', empty).update((d) => {
      d.items.push('y');
    });
    expect(server.read().items).toEqual(['y']);
  });

  it('keeps cached data when cache is on', () => {
    const cached = new JsonStore<Data>(dir, 'a.json', empty);
    cached.read();
    new JsonStore<Data>(dir, 'a.json', empty).update((d) => {
      d.items.push('z');
    });
    expect(cached.read().items).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, 'a.json'), 'utf8')).items).toEqual(
      ['z'],
    );
  });
});

describe('JsonStore shape check', () => {
  it('refuses valid JSON of the wrong shape', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'store-')), 'data');
    new JsonStore<Data>(dir, 'tokens.json', empty).update(() => {});
    writeFileSync(join(dir, 'tokens.json'), 'null');
    expect(() => new JsonStore<Data>(dir, 'tokens.json', empty).read()).toThrow(
      /tokens\.json/,
    );
    writeFileSync(join(dir, 'tokens.json'), '[]');
    expect(() => new JsonStore<Data>(dir, 'tokens.json', empty).read()).toThrow(
      /tokens\.json/,
    );
  });
});
