# DBoard

A database tool for Windows. Connect to SQLite, MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, ClickHouse, DuckDB and Firebird to browse tables, run SQL and edit data. Redis and MongoDB work too: browse and edit keys and documents and run commands.

[한국어](README.md)

![SQL editor](docs/editor.png)

## Download

Get it from [Releases](https://github.com/winjun0221/dboard/releases/latest).

- `DBoard-Setup-<version>.exe` — installer (downloads new versions automatically)
- `DBoard-<version>-portable.exe` — runs without installing (no auto-update)

No Java or database client (such as Oracle Instant Client) is needed. Only DuckDB downloads its engine (about 21 MB) once, on first use. The app isn't code-signed yet, so if Windows SmartScreen warns on first launch, choose "More info → Run anyway".

## Supported databases

| Type | Also works with |
|---|---|
| SQLite | a single file (`.db`, `.sqlite`) |
| MySQL · MariaDB | MySQL-compatible databases such as TiDB |
| PostgreSQL | PostgreSQL-compatible databases such as CockroachDB and TimescaleDB |
| SQL Server | Azure SQL |
| Oracle | Oracle 12.1 or later (connect by service name, no Instant Client needed) |
| ClickHouse | over the HTTP port (8123, 8443 for HTTPS). It has no transactions or foreign keys, so rows can't be edited in the table view (import and SQL work) |
| DuckDB | a single file (`.duckdb`). The engine is downloaded on the first connection (official npm package, checksum verified) |
| Firebird | Firebird 3.0 or later servers (connect by database file path or alias, no client library needed — embedded mode without a server isn't supported) |
| Redis | Redis-compatible servers such as Valkey. Keys appear as tables by type (string, hash, list, set, sorted set, stream), and the editor takes commands like redis-cli. Edit values and expiry, add or delete elements, create, rename and delete keys, **export keys to a file and load them again** (with types and expiry; CSV and Excel rows become hashes) |
| MongoDB | connects directly to a single server. Collection documents appear as tables (with a find filter), and the editor takes mongosh-style `db.collection.find({ … })`. Edit cells (keeping the value's type), add, edit, duplicate and delete documents, create, rename, empty and drop collections, **export and import JSON, CSV and Excel** (JSON keeps every value's type) |
| CSV · Excel files | **Files as a database**: CSV, TSV, Parquet, JSON and Excel (xlsx) files in a folder (or a single file) appear as tables (views). Query and join them with SQL and transfer them to another database (with the DuckDB engine; files are never changed) |

## Features

- **Connections** — save, duplicate and color connections, test before saving, SSH tunnel (password, private key or **SSH agent**, **multiple hops through jump servers** — like `ssh -J`, **import from `~/.ssh/config`**), **proxy** (SOCKS5, HTTP), SSL (**CA and client certificate files**, Oracle wallet), **SQL Server sign-in methods** (SQL login, **Windows authentication** (current account, no password), Windows domain account, **Entra ID** — browser sign-in with MFA, password, service principal, or this PC's Azure sign-in such as Azure CLI), **SQL to run after connecting**, **keep-alive** (dropped connections reconnect the next time they're used), **production marking** (editors start in manual commit, data-changing statements ask first, red markers), **read-only connections**, **connection folders**, export and import the connection list (without passwords), **session manager** (see connections and running queries on the server, cancel a query or kill a session, **lock waits** — see who blocks whom and disconnect the blocker), **server status** (connections, queries and transactions per second, lock waits — graphs refreshed every 2 seconds), **users and privileges** (list users and their privileges, create, change passwords, grant/revoke, drop — passwords never appear in previews or the query history)
- **Explorer** — database → schema → tables and views → columns and indexes, **procedures, functions, triggers, sequences and events** (double-click to open the source in an editor), **run procedures and functions** (fill in the arguments and run), **create views, procedures, functions and triggers** from a template for your database, table search, rename, empty or drop tables and views (shows the SQL first); also **partitions**, **materialized views** (refresh), **types, domains, extensions, synonyms and database links**, and **tablespaces**
- **Table designer** — create tables and edit columns (name, type, NULL, default, auto-increment, comment), primary key, indexes, foreign keys and **CHECK constraints**. Preview the ALTER statements before running them (for changes SQLite can't do with ALTER, the table is rebuilt and the data copied)
- **SQL editor** — syntax highlighting, autocomplete as you type (accept with `Tab`; table names, columns of the tables in FROM, `alias.column`, columns of `WITH` queries and subqueries, `JOIN … ON` from foreign keys), run the statement at the cursor or the selection (`Ctrl+Enter`), run the whole script (`Alt+X`), cancel, query history, **manual commit** (commit and rollback buttons), **format SQL** (`Ctrl+Shift+F`), **execution plan** (`Ctrl+Shift+E`, without running — drawn as a tree with cost bars), **actual execution plan** (`Alt+E`, runs the query and shows time and rows for each step; a statement that changes data asks first and is rolled back), **query variables** (`:name`, `${name}` — asks for values before running), **code templates** (`sel`, `cnt`, `ins`, `upd`, `del` + `Tab`; add your own in Settings), `Ctrl+click` a table name to open its data, hover for its columns, **SQL check** (unknown tables and columns are underlined as you type; the "Check" button asks the server, without running anything, to find syntax and permission errors too)
- **SQL script files** — save (`Ctrl+S`) and open (`Ctrl+O`) `.sql` files, script list (scripts folder and recent files), open editors come back when you restart
- **Result grid** — smooth with tens of thousands of rows, **edit right in the result** (when it reads one table with a primary key: change values, add and delete rows; the SQL is previewed before saving), click to sort, copy cells or ranges (paste straight into Excel), sum/avg/min/max of the selection, record view, **charts** (bar, line, pie, scatter — save as PNG), **pin and compare results** (pin a result, run again, and match the two by key to see same, changed and one-sided rows), export to CSV, Excel, JSON, Markdown, HTML, XML, text (TXT) or INSERT statements
- **Edit table data** — edit cells, add and delete rows, undo (`Ctrl+Z`), preview the SQL before saving, save in one transaction (everything is rolled back if anything fails), follow foreign keys, **pick foreign key values** from the referenced table (`Alt+↓`), copy rows as INSERT/UPDATE/DELETE, value viewer (pretty JSON, images, hex, save to file)
- **Global search** — find table, view, column and procedure names across all databases of a connection, or values in the table data of a schema (opens the table filtered to those rows)
- **ER diagram** — tables and foreign keys of a schema as a diagram (referenced tables laid out on the left), drag to move (positions remembered), zoom, find, show only the tables related to one table, save as PNG or SVG
- **Data compare** — match the rows of two tables (other connections and database kinds too) by key, see rows only in the source, different, or only in the target, and apply them to the target in one transaction or generate SQL
- **Maintenance** — per table: update statistics, vacuum and the like, check, rebuild indexes (preview the database's own commands, then run)
- **Visual query builder** — place tables and pick columns to build a SELECT (tables linked by foreign keys are joined automatically; drag columns to add joins), with aggregates, sorting, conditions, DISTINCT and a row limit; run it right away or open it in the editor
- **Test data** — generate realistic fake rows (names, emails, phones, addresses, dates, number ranges, lists, foreign key values…) matched to column types and names; preview, then insert in one transaction
- **Saved and scheduled tasks** — save **SQL to run** (optionally writing its result to CSV, Excel and more), export, SQL dump, data transfer and data compare settings and re-run them in one click from the "Tasks" side tab (dated file names), or **schedule** them (daily, on weekdays, or every few minutes, with a Windows notification) — turn on "Run even while DBoard is closed" and Windows Task Scheduler runs them without a window
- **Dashboards** — put several queries on one screen as charts (bar, line, pie, scatter), large numbers or tables that refresh by themselves every 10 seconds to 1 hour, drag to move and resize, mix connections. Add one straight from a result's chart with "Add to dashboard" (only statements that read data are run), **export to a file and import on another PC** (without addresses or passwords)
- **Schema documentation** — tables, columns, indexes, foreign keys and view definitions of a database or schema as one HTML file (contents and ER diagram, for printing or PDF) or Markdown (Mermaid ER)
- **Schema compare** — compare tables, views, procedures, functions, triggers and more between two databases or schemas of the same kind, see the differences (definitions line by line), and pick which SQL to run to make the target match the source
- **Data transfer** — copy tables to another database, even of a different kind (e.g. MySQL → PostgreSQL). Missing tables are created with converted types, parent tables go first, one transaction per table
- **DDL and import** — view and copy the CREATE statement, import CSV, Excel (xlsx, pick a sheet) or JSON (UTF-8 and EUC-KR detected automatically, column mapping)
- **SQL dump and SQL files** — export a database, schema or table as structure (DDL) and data (INSERT) into a `.sql` file (foreign-key order, auto-increment values and computed columns handled so it loads into another database), and run a `.sql` file statement by statement (stops and rolls back on error)
- Korean and English UI, light and dark themes

![Editing table data](docs/data.png)

## Security

- Passwords are encrypted with your Windows account (DPAPI) and can't be read by other users or PCs. Turn off "Save password" to be asked on every connect.
- A **master password** (Settings → Security) encrypts saved passwords once more on top of that (AES-256-GCM, scrypt) and locks DBoard when it opens and after it sits idle. If you forget it, you can unlock by deleting only the saved passwords.
- Each SSH server's host key (jump servers too) is remembered on first connect; the connection is refused if it changes.
- Entra ID browser sign-in happens on Microsoft's sign-in page in your default browser. DBoard never sees your Microsoft password. With "Remember sign-in" on, tokens are saved the same way as saved passwords (Windows account encryption, master password); with it off they stay in memory only.
- `UPDATE` and `DELETE` without `WHERE` ask for confirmation before running.
- Edited values are sent as parameters (`?`, `$1`), never pasted into the SQL.

## Shortcuts

| Key | Action |
|---|---|
| `Ctrl+Enter` | Run the selection, or the statement at the cursor |
| `Alt+X` | Run the whole script |
| `Ctrl+Space` · `Tab` | Show · accept autocomplete |
| `Ctrl+/` | Toggle comment |
| `Ctrl+Shift+F` · `Ctrl+Shift+E` · `Alt+E` | Format SQL · execution plan · actual plan |
| `Ctrl+S` · `Ctrl+Shift+S` · `Ctrl+O` | Save as SQL file · save as · open |
| `Ctrl+click` | On a table name in the editor: open its data |
| `Ctrl+]` | New SQL editor |
| `Ctrl+W` · `Ctrl+Tab` | Close tab · next tab |
| `Ctrl+S` · `Ctrl+Z` | Save table data or table design · undo |
| `Ctrl+C` · `Ctrl+Shift+C` | Copy results · copy with column names |

## Building

Requires Node.js 24.

```bash
npm install
npm run dev        # run in development
npm test           # tests
npm run test:db    # real-server tests against MySQL, MariaDB, PostgreSQL, SQL Server, Oracle, ClickHouse, Firebird, Redis and MongoDB in Docker
npm run e2e        # UI tests that launch the app
npm run dist       # installer → release/
```

MIT license. Licenses of bundled third-party packages are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Database logos come from [Simple Icons](https://simpleicons.org) (CC0); each logo is a trademark of its owner.
