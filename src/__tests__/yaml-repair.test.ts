import { describe, it, expect } from 'vitest';
import { repairYamlLocally } from '../core/yaml-repair.js';

describe('repairYamlLocally', () => {
  it.each([
    ['a German quote closed with a plain quote', 'a:\n  - "Die „wörtlich und/oder sinngemäß" ist unzureichend, wenn"\n  - ok', { a: ['Die „wörtlich und/oder sinngemäß" ist unzureichend, wenn', 'ok'] }],
    ['several inner quotes', 'a: "Er sagte „a" und „b" heute"', { a: 'Er sagte „a" und „b" heute' }],
    ['a quote at the end', 'a: "Er sagte „b""', { a: 'Er sagte „b"' }],
    ['already escaped quotes', 'a: "x \\"y\\" „z" w"', { a: 'x "y" „z" w' }],
    ['stray backslashes', 'a: "C:\\docs and \\n"', { a: 'C:\\docs and \n' }],
    ['inner single quotes', "a: 'it's fine'", { a: "it's fine" }],
    ['text after a quoted string', 'a: "Foo" bar', { a: '"Foo" bar' }],
    ['colons in a plain value', 'title: Foo: bar', { title: 'Foo: bar' }],
    ['reserved characters', 'tags:\n  - @foo', { tags: ['@foo'] }],
    ['objects in lists', 'a:\n  - name: "„x" y"\n    role: z', { a: [{ name: '„x" y', role: 'z' }] }],
  ])('fixes %s', (_name, yaml, expected) => {
    expect(repairYamlLocally(yaml)).toEqual(expected);
  });

  it('does not change valid values, block scalars or multi-line strings', () => {
    const yaml = 'a: |\n  k: "„x" y"\nb: "one\n  two"\n"c": "d" # note\ne: "„x" y"';
    expect(repairYamlLocally(yaml)).toEqual({ a: 'k: "„x" y"\n', b: 'one two', c: 'd', e: '„x" y' });
  });

  it.each(['tags: "a", "b"', 'a: "open\nb: 1', 'a: [x', 'a: "„x" y" # note', 'just text', '- a'])(
    'leaves unclear input to the model: %s',
    (yaml) => expect(repairYamlLocally(yaml)).toBeNull()
  );
});
