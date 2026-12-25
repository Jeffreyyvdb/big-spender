# Notes for coding agents

Run `npm ci` once in a new worktree. These commands are light, so run them directly, even on a
machine where heavy jobs wait in a queue. A wait there can take minutes; the commands take seconds.

| Command                  | Time  | Peak memory |
| ------------------------ | ----- | ----------- |
| `npm ci`                 | 5 s   | 300 MB      |
| `npm run check`          | 0.5 s | 150 MB      |
| `npm run build`          | 0.5 s | 150 MB      |
| `npx prettier --check .` | 3 s   | 300 MB      |

`npm test` is the heavy one: about 30 s on many cores. Queue that one. While you work on one file,
run `node --test test/<name>.test.ts`, then the full suite once at the end.
