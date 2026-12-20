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
    ['a missing space after a dash', 'tags:\n  - a\n  -BRAO\n  - b', { tags: ['a', 'BRAO', 'b'] }],
    ['a double dash', 'tags:\n  - a\n  --media', { tags: ['a', 'media'] }],
    ['text with a colon between other texts', 'bad: "„x" y"\nl:\n  - a\n  - Note: some text', { bad: '„x" y', l: ['a', 'Note: some text'] }],
    ['a missing space after a key', 'a: x\nscope:Regelt: alles\nb: y', { a: 'x', scope: 'Regelt: alles', b: 'y' }],
    ['a block marker in front of text', 'a: x\nscope:>Zentrale Behörde', { a: 'x', scope: 'Zentrale Behörde' }],
    ['colons in text over several lines', 'a: Das ist: eins\n  und zwei: drei\nb: y', { a: 'Das ist: eins und zwei: drei', b: 'y' }],
    ['list items that go on at the same column', 'a:\n  - Abgrenzung: Die Haftung ist zu trennen;\n    andere Vorwürfe nicht\n  - ok', { a: ['Abgrenzung: Die Haftung ist zu trennen; andere Vorwürfe nicht', 'ok'] }],
    ['quotes in text over several lines', 'a: "Ein „Wort" und\n  mehr"', { a: 'Ein „Wort" und mehr' }],
    ['markdown at the start of a value', 'a:\n  - **Fett**: x\n  - [[§ 7 StVG]] und', { a: ['**Fett**: x', '[[§ 7 StVG]] und'] }],
    ['wrong indentation in a block scalar', 'a:\n  - >-\n    eins\n   zwei\n  - b', { a: ['eins zwei', 'b'] }],
  ])('fixes %s', (_name, yaml, expected) => {
    expect(repairYamlLocally(yaml)).toEqual(expected);
  });

  it('does not change valid values, block scalars or multi-line strings', () => {
    const yaml = 'a: |\n  k: "„x" y"\nb: "one\n  two"\n"c": "d" # note\ne: "„x" y"';
    expect(repairYamlLocally(yaml)).toEqual({ a: 'k: "„x" y"\n', b: 'one two', c: 'd', e: '„x" y' });
  });

  it('keeps negative numbers, URLs, times and objects in a file that needs a repair', () => {
    const yaml = 'bad: "„x" y"\nn:\n  - -5\nurl: http://a.b/c\nat: 10:30\nl:\n  - name: x: y\n    role: z\n  - >-\n    t';
    expect(repairYamlLocally(yaml)).toEqual({
      bad: '„x" y', n: [-5], url: 'http://a.b/c', at: '10:30', l: [{ name: 'x: y', role: 'z' }, 't'],
    });
  });

  it.each(['tags: "a", "b"', 'a: "open\nb: 1', 'a: [x', 'a: "„x" y" # note', 'just text', '- a'])(
    'leaves unclear input to the model: %s',
    (yaml) => expect(repairYamlLocally(yaml)).toBeNull()
  );
});
