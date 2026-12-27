# Changelog 0.5

### 0.5.0

What is new for you:

- **Plans can group their work into forests.** One pull request, one implementer and one critic cover a whole forest of related tasks. `forest group` proposes the groups, and you can change them by hand.
- **Shared work can be promoted.** `forest promote` moves work that several tasks need into a parent forest, so it is done once for all of them.
- **Ready, claim and complete per forest.** `ready --forests` shows which forests can start now, one claim covers a whole forest and can change hands with a note, and `complete --forest` finishes it. You still accept each task on its own.
- **Plans without forests stay unchanged.** Nothing has to be converted.
- **Update every copy first.** A plan with forests needs 0.5.0 on every machine that reads it. Older versions stop with a clear message instead of misreading it, so update the plugin everywhere before you make the first forest.
