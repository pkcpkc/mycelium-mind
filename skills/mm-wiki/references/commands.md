# mm-wiki commands

<!-- Generated from src/wiki-cli/spec.ts: do not edit by hand. -->

Search and read a Mycelium Mind vault's compiled wiki, straight from its Markdown files. Every command takes `--json` (the result as JSON on stdout, errors as JSON on stderr) and `--help`.

Reads only (safe to run without asking): `mm-wiki search`, `mm-wiki get`, `mm-wiki list`, `mm-wiki categories`, `mm-wiki similar`, `mm-wiki links`, `mm-wiki stats`.

## `mm-wiki search <query> [flags]`

Find pages by words, best first, each with its best passage *(reads only)*

Titles, aliases and tags count most, then headings and descriptions, then the text. Put words in double quotes
inside the query to find them together: '"interest rate" policy'. Finding nothing is a success with total 0.

| Argument | Type | Meaning |
| --- | --- | --- |
| `<query>` | string | The words to look for |
| `-c, --category` | string | Only this category: a collection such as concepts or persons, or summaries, overviews |
| `--type` | string | Only pages of this frontmatter type, e.g. Concept |
| `--tag` | string | Only pages with this tag |
| `--status` | draft\|stable\|deprecated | Only pages with this status |
| `-n, --limit` | integer | The most entries to return (default `10`) |
| `--vault` | string | The vault (the folder that holds wiki/). Default: $MM_VAULT, else the current folder or the nearest one above it with a wiki/ |

Exit codes: 0, 1, 4. Prints: The best pages with snippets.

## `mm-wiki get <page> [flags]`

Print a page, or one section of it *(reads only)*

| Argument | Type | Meaning |
| --- | --- | --- |
| `<page>` | string | A page by path (collections/persons/Ada Lovelace.md), title, alias or file name. Quote names with spaces |
| `-s, --section` | string | Only this heading and what is below it |
| `--vault` | string | The vault (the folder that holds wiki/). Default: $MM_VAULT, else the current folder or the nearest one above it with a wiki/ |

Exit codes: 0, 1, 2, 3, 4. Prints: The page's Markdown; with --json also its properties and headings.

## `mm-wiki list [flags]`

List pages by category, type, tag or status *(reads only)*

| Argument | Type | Meaning |
| --- | --- | --- |
| `-c, --category` | string | Only this category: a collection such as concepts or persons, or summaries, overviews |
| `--type` | string | Only pages of this frontmatter type, e.g. Concept |
| `--tag` | string | Only pages with this tag |
| `--status` | draft\|stable\|deprecated | Only pages with this status |
| `-n, --limit` | integer | The most entries to return (default `100`) |
| `--vault` | string | The vault (the folder that holds wiki/). Default: $MM_VAULT, else the current folder or the nearest one above it with a wiki/ |

Exit codes: 0, 1, 4. Prints: The pages by path.

## `mm-wiki categories [flags]`

The categories, types and tags in use, with page counts *(reads only)*

| Argument | Type | Meaning |
| --- | --- | --- |
| `--vault` | string | The vault (the folder that holds wiki/). Default: $MM_VAULT, else the current folder or the nearest one above it with a wiki/ |

Exit codes: 0, 1, 4. Prints: The values the filters take.

## `mm-wiki similar <page> [flags]`

Pages related to a page, best first, with the reasons *(reads only)*

Compares links, tags, sources and distinctive words.

| Argument | Type | Meaning |
| --- | --- | --- |
| `<page>` | string | A page by path (collections/persons/Ada Lovelace.md), title, alias or file name. Quote names with spaces |
| `-c, --category` | string | Only this category: a collection such as concepts or persons, or summaries, overviews |
| `--type` | string | Only pages of this frontmatter type, e.g. Concept |
| `--tag` | string | Only pages with this tag |
| `--status` | draft\|stable\|deprecated | Only pages with this status |
| `-n, --limit` | integer | The most entries to return (default `10`) |
| `--vault` | string | The vault (the folder that holds wiki/). Default: $MM_VAULT, else the current folder or the nearest one above it with a wiki/ |

Exit codes: 0, 1, 2, 3, 4. Prints: The related pages.

## `mm-wiki links <page> [flags]`

What a page links to, and which pages link to it *(reads only)*

| Argument | Type | Meaning |
| --- | --- | --- |
| `<page>` | string | A page by path (collections/persons/Ada Lovelace.md), title, alias or file name. Quote names with spaces |
| `--vault` | string | The vault (the folder that holds wiki/). Default: $MM_VAULT, else the current folder or the nearest one above it with a wiki/ |

Exit codes: 0, 1, 2, 3, 4. Prints: Outgoing and incoming links.

## `mm-wiki stats [flags]`

Page counts, links to missing pages, and pages with invalid frontmatter *(reads only)*

| Argument | Type | Meaning |
| --- | --- | --- |
| `-n, --limit` | integer | The most missing pages to list (default `20`) |
| `--vault` | string | The vault (the folder that holds wiki/). Default: $MM_VAULT, else the current folder or the nearest one above it with a wiki/ |

Exit codes: 0, 1, 4. Prints: The state of the wiki.
