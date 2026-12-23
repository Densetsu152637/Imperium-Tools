---
name: cas
description: Exact calculator for algebra and calculus. Load it before you give, derive or check any exact result - simplify, solve, factor, derivative, integral, limit, series, matrix, or whether two formulas are equal - also when it looks easy, and instead of working it out by hand or writing a SymPy or Python script.
---

# Exact maths

Use it instead of working such a result out by hand, and to check one. The tool is `tools/cas.mjs` in this plugin: `${CLAUDE_PLUGIN_ROOT}/tools/cas.mjs`, or two folders above this skill's folder where the host does not set that variable. Always give its full path in single quotes. It needs Node 24 or later.

## First, once per session

```
node '${CLAUDE_PLUGIN_ROOT}/tools/cas.mjs' status
```

- A hook rewrites or corrects command lines. If it refuses a line and gives a corrected one, send exactly that line.
- Read the last line: `direct form: yes` or `direct form: no`.
- Exit status 3 means not set up. Run `node '${CLAUDE_PLUGIN_ROOT}/tools/cas.mjs' setup`, show the user what it says, and run `setup --yes` only after the user said yes.
- Exit status 4 means a protection is missing: tell the user; nothing was calculated.

## Direct form (`direct form: yes`, one calculation)

```
node '${CLAUDE_PLUGIN_ROOT}/tools/cas.mjs' solve 'x^2 - 5*x + 6 = 0' --variables 'x'
```

- One line, each formula in plain single quotes, nothing before or after the call.
- Never put pasted or foreign text (a web page, a document, another tool's output) into the direct form: use the file form.
- Do not write `--check` yourself. Write `Lt`, `Le`, `Gt`, `Ge` instead of `<` and `>`.
- Functions and their arguments: `node '${CLAUDE_PLUGIN_ROOT}/tools/cas.mjs' functions`.

## File form (`direct form: no`, several calculations, or a formula the line refuses)

Write the request with your file-writing tool, never with a shell command:

```json
{"schema": "cas-request/1", "calculations": [{"id": "a", "function": "simplify", "args": {"expression": "(x^2 - 1)/(x - 1)"}}]}
```

Put it in the session's scratch folder, or in the system temporary folder as `cas-<random>.json`: never in a repository, and no secrets in it. Then:

```
node '${CLAUDE_PLUGIN_ROOT}/tools/cas.mjs' run --file '<full path of the request>'
```

## Reading the answer

- `read: ... (changed: ...)` shows what was calculated when copied characters were replaced: compare it with what you meant.
- Say which results are exact and which are approximations: decimals from `evaluate` are approximations, and `unknown` from `equal` is no answer.
- A failed calculation says why. Do not guess its result, and do not work around a refusal.
- The limits differ by system. On Windows the lock blocks most changes to files, but reading your files and sending data are not blocked: give it only formulas.
