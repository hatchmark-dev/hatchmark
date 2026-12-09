/**
 * Every diagnostic code Hatchmark can emit. Codes are stable across releases: a code is never
 * reused for a different problem, and a retired code stays listed with its last meaning.
 *
 * Ranges: HM0xxx command line usage, HM1xxx files and YAML syntax, HM2xxx references between files and to data,
 * HM3xxx spec shape (schema), HM4xxx data rules, HM5xxx design rules, HM6xxx API and serving,
 * HM9xxx internal errors.
 */
export const CODES = {
  HM0001: {
    title: "unknown command",
    explanation:
      "The first word after hatchmark is not a command. Run hatchmark --help for the list.",
  },
  HM0002: {
    title: "invalid option or argument",
    explanation:
      "An option is unknown, takes a value that is not allowed, or an argument is not expected. Run hatchmark <command> --help for the options and an example.",
  },
  HM0003: {
    title: "missing argument",
    explanation:
      "The command needs an argument that was not given. Run hatchmark <command> --help.",
  },
  HM0004: {
    title: "would overwrite existing files",
    explanation:
      "hatchmark init found files it would write already in the target directory, and wrote nothing. The diagnostic lists them. Pass --force to overwrite them, or choose another directory. AGENTS.md and .gitignore are always merged, never overwritten. hatchmark build replaces its output directory on every run, so it refuses one that is not empty and holds no _hatchmark/ folder (it did not write it), or one that contains the project. Empty the directory or pass another --out.",
  },
  HM0005: {
    title: "unbalanced AGENTS.md markers",
    explanation:
      "hatchmark init manages one block in AGENTS.md between a <!-- hatchmark:start --> line and a <!-- hatchmark:end --> line. It found a different number of markers, or the end before the start, and left AGENTS.md alone rather than guess. The diagnostic lists the marker lines. Keep exactly one start line before one end line, or delete every marker line so init appends a fresh block.",
  },
  HM0006: {
    title: "dev server cannot listen",
    explanation:
      "hatchmark dev could not listen on the port and host it was given: another process uses the port, or the host is not an address of this machine. Stop the other process, or pass another --port or --host. Without --port, dev tries the next free port on its own.",
  },
  HM0007: {
    title: "dev server cannot watch the project",
    explanation:
      "hatchmark dev starts only once it watches every file of the project, so that no edit is missed. The watcher did not finish its first scan within 15 seconds, usually because a directory in the project cannot be read; the diagnostic names the file system error when there is one. Make every directory readable, or move what cannot be read out of the project, and run dev again.",
  },
  HM0008: {
    title: "query is not a single read-only statement",
    explanation:
      "hatchmark data query runs exactly one SELECT statement over the project's file sources and ran nothing: the query was empty, held more than one statement, was another kind of statement such as CREATE, COPY, ATTACH or SET, or read or wrote a file that is not one of the sources. Pass one SELECT, such as SELECT * FROM orders LIMIT 10. A trailing semicolon is fine.",
  },
  HM0009: {
    title: "query failed",
    explanation:
      "DuckDB could not parse, bind or run the query given to hatchmark data query; the message is DuckDB's. Each file source is a table named after the source, with the columns hatchmark data describe <source> lists. Files outside the sources cannot be read, and the session time zone is UTC.",
  },
  HM0010: {
    title: "cannot install the agent skill",
    explanation:
      "hatchmark skills install, or hatchmark init, wrote nothing because a skill directory it writes cannot be written safely. A path on the way, such as .claude or .claude/skills, or an entry inside the hatchmark skill directory is a symlink, a FIFO or something else that is not a regular file or directory (Hatchmark never reads or writes through one, even with --force); a path cannot be read or written (EACCES, EPERM, EROFS or ENOSPC); the installed copy was changed since it was installed (a file differs from the SHA-256 in its .hatchmark-skill.json, or was added or deleted); or a hatchmark skill directory exists that Hatchmark did not write (it has no .hatchmark-skill.json). The diagnostic lists the paths. Move, fix or remove them, pass --force to replace a changed copy or one Hatchmark did not write, or choose another --agent or --scope. With --scope user, HOME must be set.",
  },
  HM0011: {
    title: "no browser to render with",
    explanation:
      "hatchmark render draws the built page in a Chromium-based browser so the PNG matches what readers see, and found none it could start. It looks for the executable in HATCHMARK_BROWSER, then Playwright's Chromium headless shell, then an installed Chrome or Edge. Install Chrome, set HATCHMARK_BROWSER to a Chrome or Chromium executable, or rerun with --install-browser to download the Chromium headless shell once into Playwright's browser cache.",
  },
  HM0012: {
    title: "suggestion not delivered",
    explanation:
      "hatchmark suggest did not get the suggestion accepted by Hatchmark's suggestion endpoint. The suggestion was not sent when the connection failed before the request went out: the network is down or blocks api.hatchmark.dev. Rejected by the service, with the status, when it answered anything other than 201: unavailable (5xx), a redirect (never followed) or too many suggestions from this network recently (the help line says when to try again); run the same command again later. Delivery is unconfirmed when there was no answer within 10 seconds or the connection dropped after the request went out: the suggestion may have arrived, and sending it again may deliver it twice; the JSON result then has sent: null. Hatchmark never queues a suggestion or resends it later. A suggestion typed at the prompt is saved as a draft that hatchmark suggest --from <path> sends.",
  },
  HM1010: {
    title: "report structure",
    explanation:
      "A report in reports/<name>.md is YAML frontmatter between two --- lines, then Markdown prose and ```hatchmark fences. Each fence holds exactly one dashboard block as a YAML mapping, and ends with a ``` line. The frontmatter or a fence is not closed, the frontmatter is not a mapping, or a fence is empty or holds something other than one block. Close it, or write one block such as type: line with metrics and a grain.",
  },
  HM1001: {
    title: "file cannot be read",
    explanation:
      "Hatchmark could not read a file it expected. Check that the path exists inside the project and that the process can read it.",
  },
  HM1002: {
    title: "invalid YAML syntax",
    explanation:
      'Spec files are YAML 1.2, one document per file, read with the core schema. Indent with spaces, never tabs; items of one mapping or list start at the same column; a value that contains ": " or starts with a character such as {, [, *, & or ! needs quotes. The diagnostic points at the first place that cannot be parsed.',
  },
  HM1003: {
    title: "duplicate key",
    explanation:
      "A mapping has the same key twice. YAML forbids it and parsers disagree on which one wins, so Hatchmark rejects the file. Keep one of the two and delete the other.",
  },
  HM1004: {
    title: "invalid file name",
    explanation:
      "Metric and dashboard names come from their file names, so a file name must be lowercase snake_case (metrics/net_revenue.yaml), and a metric may not be named and, or, not or null, which are operators in formulas. Dashboard names may also contain hyphens, since they become URL paths. Rename the file.",
  },
  HM1005: {
    title: "project config not found",
    explanation:
      "No hatchmark.yaml was found in the working directory. Run the command from the project root, pass --cwd, or create a project with hatchmark init.",
  },
  HM1006: {
    title: "YAML feature not allowed in spec files",
    explanation:
      "Spec files use plain YAML so every value reads the same in every tool: anchors (&name), aliases (*name), merge keys (<<), tags other than the core ones (!!str, !!int, !!float, !!bool, !!null, !!map, !!seq), a core tag that does not fit its value, keys that are not strings, a %YAML directive other than 1.2 and a second document after --- are errors. So is a number not written as JSON writes it (0123, +1, 0x10, .5, .inf): quote it to keep it a string, as the safe fix does. SQL must be a literal block scalar (sql: |), because a folded or multi-line plain value joins lines with spaces and a -- comment would hide the lines after it. Write the value out in full where it is used, and quote a key that YAML would read as a number, boolean or null.",
  },
  HM1007: {
    title: "spec file is not YAML",
    explanation:
      "Spec files are YAML with the .yaml extension: hatchmark.yaml, metrics/<name>.yaml, dashboards/<name>.yaml and segments/<name>.yaml. A .json or .yml file in their place is not read, so the diagnostic names the .yaml file Hatchmark expects. Write the spec as YAML in that file and delete the old one.",
  },
  HM1008: {
    title: "comment after an unquoted value",
    explanation:
      'In YAML, a # after a space or tab starts a comment, so value: Store #12 is read as Store. A filter value, a select default or a one-line sql followed by a comment on the same line gets this warning, because a store or order number, or a SQL expression, can contain #. Quote the value to keep the #, such as value: "Store #12", write SQL as a literal block (sql: |), or move the comment to its own line.',
  },
  HM2001: {
    title: "unknown source",
    explanation:
      "A metric names a table that is not a key of sources in hatchmark.yaml. Add the source, or use one of the listed names.",
  },
  HM2003: {
    title: "unknown metric",
    explanation:
      "A dashboard, ratio metric or text reference names a metric with no file under metrics/. The name is the file name without .yaml. Create the metric file or use one of the listed names.",
  },
  HM2004: {
    title: "circular metric reference",
    explanation:
      "Ratio, formula and per_entity metrics refer to other metrics, and the chain of references loops back to where it started. Point one of them at an aggregate metric instead.",
  },
  HM2005: {
    title: "metric has no time column",
    explanation:
      'This block needs to place rows in time (a time series, a time-bucketed bar chart, or a KPI comparison), but the metric has no time field. Add time: <date column> to the metric, or set compare to "none" on a KPI. A ratio metric uses the time columns of its numerator and denominator.',
  },
  HM2006: {
    title: "table option names a metric the table does not show",
    explanation:
      "Every name in a table's percentOfTotal or bars must also be listed in the table's metrics.",
  },
  HM2007: {
    title: "invalid metric reference in text or a title",
    explanation:
      "Text blocks and block titles insert metric values with {{metric}}, {{metric.previous}}, {{metric.change}} or {{metric.change_pct}}. The reference is malformed, uses an unknown field, or does not close.",
  },
  HM2008: {
    title: "duplicate id",
    explanation:
      "Two blocks or two filters in one dashboard have the same id. Ids must be unique within a dashboard.",
  },
  HM2009: {
    title: "sort key not shown",
    explanation: "sort.by must be one of the block's metrics or one of its by columns.",
  },
  HM2010: {
    title: "data file not found",
    explanation:
      "A source in hatchmark.yaml points at a file that does not exist, or at something that is not a regular file, such as a folder or a pipe. Paths are relative to hatchmark.yaml.",
  },
  HM2011: {
    title: "comparison is turned off",
    explanation:
      'A text reference asks for {{metric.previous}}, {{metric.change}} or {{metric.change_pct}}, but the dashboard\'s period.compare is "none", so there is no comparison period to read. Set period.compare, or insert only {{metric}}.',
  },
  HM2012: {
    title: "ratio or formula operands placed in time differently",
    explanation:
      "One operand of a ratio or formula is placed in time (it has a time column, or is read at an instant) and another is not, so a dashboard period would window them differently and the result would mix periods. Give every operand a time column, or none.",
  },
  HM2013: {
    title: "filter applies to only some sources of a block",
    explanation:
      "A dashboard select filter must apply to every source a block reads, including every source a ratio, formula or lookup reaches. If a ratio's numerator comes from a source with the filter column and its denominator from one without, the block would divide filtered rows by unfiltered rows. Hatchmark reads column names from CSV headers and, when the host can read the file (the CLI uses DuckDB), from Parquet and JSON files; when it cannot read them it reports this too. Column names match case-insensitively, as DuckDB resolves them. Keep such metrics in separate blocks, or drop the filter.",
  },
  HM2014: {
    title: "CSV header too long",
    explanation:
      "The first record of a CSV source is longer than 16 MiB, so Hatchmark does not read it as column names rather than guess from part of it. This usually means the delimiter or quoting is wrong. Fix the file, set the source's delimiter, or set header: false.",
  },
  HM2015: {
    title: "data cannot be queried",
    explanation:
      "Running a dashboard's queries failed: a data file cannot be read, a column a metric names is not in the data, a time column is not a date or timestamp, a filter is bound to a value it cannot take, an exact decimal sum needs more than DuckDB's 38 digits, latest_data found no dates because the time columns are empty, or a sql metric reads a file, URL or database that is not one of the project's sources, such as with read_csv, postgres_scan or sqlite_scan, or runs SQL statements of its own. The message carries the cause. Fix the data or the metric, or set period.asOf to a fixed date.",
  },
  HM2016: {
    title: "glob characters in a source path",
    unsupported: true,
    explanation:
      "A source path in hatchmark.yaml contains *, ? or [. DuckDB reads such a path as a glob pattern, so it could read several files, or other files than the one named, even when a file with exactly that name exists. Hatchmark reads one file per source and does not escape these characters, so rename the file. The fix suggests a name with _ in their place, and it is unsafe because the file itself must be renamed too. Sources that read several files will come later as an explicit field, not as a pattern in path.",
  },
  HM2017: {
    title: "reserved column name",
    explanation:
      "A column of a source's data file has a name starting with __hm_ (in any case). Hatchmark adds columns with that prefix when it loads a source, such as the row's place in the file, which keeps sums of floating-point values in a fixed order, so a source column may not use it. Rename the column in the data file.",
  },
  HM2018: {
    title: "column not in source",
    explanation:
      "A metric, lookup, target or segment names a column the source does not have, or a block groups by (by, split) a column that a source its metrics read does not have, such as the denominator's source of a ratio across two sources. Hatchmark knows the columns of a file source when it can read them (see HM2013), and of lookup sources from their parts (lookup columns read as <table>.<column>); names match case-insensitively for ASCII letters, as in DuckDB.",
  },
  HM2019: {
    title: "lookup of a lookup",
    unsupported: true,
    explanation:
      "A lookup source's from or lookup table is itself a lookup source. Lookups join file sources only, one level deep: point from at the base file source and list every table to join in one lookup source.",
  },
  HM2020: {
    title: "unknown name in an expression",
    explanation:
      "A formula refers to a metric that has no file under metrics/, or a per_entity where or expr uses a name other than current and prior. The diagnostic points at the name and suggests the closest one.",
  },
  HM2021: {
    title: "unknown segment",
    explanation:
      "A metric, target or test names a segment with no file under segments/. The name is the file name without .yaml.",
  },
  HM2022: {
    title: "unknown target",
    explanation:
      "A block's target names an id that none of the block's metrics lists under targets. The id is the target's id in metrics/<name>.yaml, not its label. The diagnostic lists the ids the block's metrics define and suggests the closest one.",
  },
  HM2023: {
    title: "test data for a source the metric does not read",
    explanation:
      "A test's data swaps a source for a fixture file, but the metric does not read that source, directly or through a lookup, ratio, formula, per_entity, segment or in_table filter. The swap would have no effect, so the test would not test what it says. Remove the entry, or name the source the metric reads.",
  },
  HM2024: {
    title: "chart narrower than 3 columns",
    explanation:
      'A line, area, bar, pie, donut, scatter, map, bar_list, cohort, waterfall, funnel or heatmap block has "span" 1 or 2. At that width the axis labels, the key and the plot (or a bar list\'s names, bars and values) cannot all fit, so Hatchmark draws the block 3 columns wide anyway and the grid row reflows around it. Set "span" to 3 or more to say what the page will show; the fix sets it to 3 and is safe. Use a kpi block (with sparkline: true for a trend) when the space is meant for one number.',
  },
  HM2026: {
    title: "table grows with the page in a shared row",
    explanation:
      'A table with overflow: page grows as tall as its rows, but this one shares its grid row with other blocks, and a grid row is as tall as its tallest card. Its neighbours stretch to the table\'s height with empty space below their content. Remove "overflow" (a table in a shared row scrolls inside its card by default), or give the table its own row with span: 12.',
  },
  HM2031: {
    title: "height on a table that grows with the page",
    explanation:
      'A table with overflow: page grows as tall as its rows, so a "height" preset on it has no effect. Remove "height" (the fix does, and is safe: the page does not change), or remove "overflow" so the table scrolls inside a card of that height.',
  },
  HM2075: {
    title: "rowsPerPage on a table that fits on one page",
    explanation:
      'A table with "limit" and no subtotals keeps at most that many rows (plus one Other row with other: true). When they fit on one page of "rowsPerPage", the table never shows Previous and Next, so the option has no effect. Remove "rowsPerPage" (the fix does, and is safe: the page does not change), or raise "limit" above it.',
  },
  HM2028: {
    title: "cards side by side with different heights",
    explanation:
      'Cards that sit side by side end level. Charts in one grid row are drawn at the tallest "height" preset among them, and KPIs in one strip at the tallest among the strip\'s KPIs, so a shorter preset is drawn taller on wide screens. Below 1024 px cards stack, and every card, each KPI included, keeps its own preset. Set the same height on every card in the row (the fix sets this one to the height it is drawn at, which also changes how it looks on phones), or give the chart its own row with span: 12. Tables keep their own height.',
  },
  HM2030: {
    title: "filter on a column no source has",
    explanation:
      "A select filter's column, or the columns of a segment in a segment filter, are in none of the sources the dashboard's blocks read, so turning the filter or the segment on would change nothing. Name a column one of the dashboard's sources has, or remove the filter or the segment.",
  },
  HM2029: {
    title: "in_table key of another type",
    explanation:
      "An in_table or not_in_table filter compares a column with another source's key column. Hatchmark compares two integer columns of any width exactly and two text columns as text, and nothing else: converting a number to text, or an integer to a floating-point or decimal number, can make different values match or fail on values that fit their own column. So check rejects any other pair of types and names both. Store both columns with the same type, for example write the key list's ids as integers, or cast one side where the data is produced.",
  },
  HM2025: {
    title: "grain no block switches to",
    explanation:
      "A grain filter offers a grain that no line, area or bar block lists in its grains, so choosing it changes nothing on the page. The filter drives only blocks whose grains include the chosen grain, compared at the project anchors. Add the grain to the blocks that should switch, or remove the option.",
  },
  HM2027: {
    title: "group names a series the chart does not draw",
    explanation:
      'Every series in a block\'s groups must be one the chart draws: a name from the block\'s metrics or, when the block splits, a split value as the chart labels it (null is "(empty)"). Metric names are checked against metrics as an error. Split values come from the data, so build warns when a listed value has no rows under the dashboard\'s filters in any period up to the as-of. A value missing from only some periods is not warned about: the group keeps the colour step of every listed series, so colours stay put while it is missing. When the split holds both empty values and the text "(empty)", a group that lists "(empty)" takes the empty values and build warns about the text.',
  },
  HM2032: {
    title: "diverging map scale off centre",
    explanation:
      "A map block's threshold scale sets a midpoint, which makes it diverging: classes below the midpoint take one hue and classes above it the other. That reads only when both sides have as many classes. With an even number of classes, make the midpoint one of the breaks, the middle one; with an odd number, put it inside the middle class, with as many breaks below it as above. For example breaks [-10, -2, 2, 10] with midpoint 0.",
  },
  HM2033: {
    title: "tile map of a geography without tiles",
    unsupported: true,
    explanation:
      'shape: "tiles" draws one equal tile per region, laid out roughly as the regions lie. Hatchmark has a tile layout for us-states only: 50 states, DC and Puerto Rico. A world map has too many countries of too many sizes for one readable grid, so world-countries draws its boundaries; remove shape or set geo: us-states.',
  },
  HM2034: {
    title: "tile set on a map that draws boundaries",
    explanation:
      'tile chooses the tile of shape: "tiles" (square or hex). On a map that draws its boundaries it has no effect. Add shape: tiles, or remove tile.',
  },
  HM2036: {
    title: "scale set on a symbol map",
    explanation:
      'scale sets how a filled map splits its values into colour classes. shape: "symbols" sizes a circle by each value instead, with no classes, so the scale has no effect. Remove scale, or remove shape to colour the regions by class.',
  },
  HM2037: {
    title: "symbols on a county map",
    explanation:
      'shape: "symbols" draws one circle per region. A county map has 3,222 regions, so the circles cover each other and the page grows to several megabytes. Colour the counties instead by removing shape (a rate, ratio or average reads well), or set geo: us-states for a circle per state.',
  },
  HM2035: {
    title: "row group too narrow for its blocks",
    explanation:
      'A group with direction: row gives each block a share of its width in proportion to "span". A chart needs at least 3 grid columns and a KPI its tile; when a share falls below that at 1440 px, the row is drawn as a column there, one block above the other. Widen the group, widen the narrow block inside it, or set direction: column to say what the page will show. Narrower pages may stack a row that fits at 1440 px. On a page beside the navigation sidebar, the check uses the narrower width a 1440 px window leaves the page.',
  },
  HM2040: {
    title: "database credentials not set",
    explanation:
      "A postgres or mysql source names, in env, the environment variable that holds its connection string, and that variable is not set. Connection strings never go in hatchmark.yaml. check then reads the source's columns from the newest local copy in .hatchmark/cache (a note), or, when there is none, leaves its columns unchecked (a warning); build and dev cannot read the rows and stop with an error. Set the variable in the shell or in CI secrets, such as SHOP_DATABASE_URL=postgresql://reader:...@db.example.com:5432/shop. For a snowflake source, the variable holds the path to a PEM private key or JSON credential file, or its contents. For a posthog source, the variable holds a PostHog personal API key with the Query Read scope. For a stripe source, it holds a Stripe restricted API key with read access; check then reads the newest synced copy of the account in .hatchmark/stripe, without contacting Stripe.",
  },
  HM2041: {
    title: "database cannot be reached",
    explanation:
      "Connecting to a postgres or mysql source failed: the host or port is wrong or not reachable from this machine, the database refused the user or password, the database name is wrong, it did not answer within 30 seconds, or a URL password has an unencoded @ or / (write them as %40 and %2F). Hatchmark uses only the password in that variable: PGPASSWORD, ~/.pgpass, a PostgreSQL service file and MYSQL_PWD are ignored, so a connection string without a password connects only where the database needs none. The message carries the driver's reason with every password replaced by ***. Check the connection string in the variable the source's env names, and that a firewall or VPN lets this machine reach the database. For a bigquery source, the variable holds a credential file path, its JSON or an access token: it could not be read or parsed, BigQuery refused it (an access token expires after about an hour), or its account lacks BigQuery Job User and Read Session User on the project or Data Viewer on the dataset. GOOGLE_APPLICATION_CREDENTIALS, gcloud's default credentials and the metadata server are never used. For a snowflake source, the variable holds a PEM private key, a credential file path or JSON: it could not be read or parsed, Snowflake refused the key-pair JWT or role, no warehouse is active, or Snowflake could not be reached. For a posthog source, PostHog refused the API key (it needs the Query Read scope and access to the project), has no project with that id at host, or could not be reached; US Cloud is https://us.posthog.com and EU Cloud https://eu.posthog.com. For a stripe source, Stripe refused the key (a publishable pk_ key cannot read), the restricted key lacks Read access to a resource the message names (Customers, Products, Prices, Subscriptions, Invoices, Charges, Balance transaction sources or Events), Stripe kept failing or could not be reached, or another Hatchmark command was syncing the same account; the sync keeps what it stored, so running the command again goes on from there.",
  },
  HM2042: {
    title: "table not in database",
    explanation:
      "The table of a postgres, mysql, duckdb or sqlite source is not in the database, or the user cannot see it. A table without a schema is looked up in the default schema (public in PostgreSQL, the connection's database in MySQL, main in a DuckDB or SQLite file); write schema.table for another one. Names are matched exactly as written, so a PostgreSQL table created with capital letters needs them here too. Columns of a table that does exist are checked as for files (HM2018).",
  },
  HM2043: {
    title: "column type Hatchmark cannot read",
    explanation:
      "A metric uses a column of a database source whose type does not fit how the metric uses it: a summed or averaged column that is not a number, a time column that is not a date or timestamp, or a column of a type Hatchmark does not compare or group (INTERVAL, BLOB, arrays, structs and maps). UUID, JSON, TIME and enum columns are read as text. A PostgreSQL numeric with a negative scale, such as numeric(5,-2), fails for the whole source because DuckDB's postgres extension misreads it. Cast the column in the source's query, such as query: SELECT id, amount::numeric(18,2) AS amount FROM orders, or point the metric at another column. A SQLite column that holds a value of another type than it declares, such as text in an INTEGER column, fails when the table is read; fix the values or read it through a view that casts the column.",
  },
  HM2044: {
    title: "database extension cannot be loaded",
    explanation:
      "Hatchmark reads postgres, mysql and sqlite sources with DuckDB's postgres, mysql and sqlite extensions, and sqlserver and bigquery sources with the community mssql and bigquery extensions, which DuckDB downloads from extensions.duckdb.org or community-extensions.duckdb.org the first time and keeps in ~/.duckdb/extensions. Cloud storage sources use the httpfs and azure extensions the same way. The download or the load failed, usually because the machine is offline or a proxy blocks the host. Let the machine reach extensions.duckdb.org once, set http_proxy to the proxy that reaches it, or copy the extension files for this DuckDB version and platform into ~/.duckdb/extensions.",
  },
  HM2045: {
    title: "date-time in a database query is ambiguous",
    explanation:
      "A mysql or bigquery source with a query and a timezone returns a date-time column. DATETIME holds a wall-clock time and TIMESTAMP an instant, but DuckDB's mysql and bigquery extensions read both from a query as the same type, so Hatchmark cannot tell whether to read the value in the source's timezone or as UTC, and a wrong guess moves rows across day and month boundaries. Read the column with table:, where Hatchmark knows its type from the catalog, or convert it to UTC in the query, such as CONVERT_TZ(created_at, 'America/New_York', '+00:00') for a MySQL DATETIME or DATETIME(TIMESTAMP(created_at, 'America/New_York')) for a BigQuery one, and remove timezone from the source. Without timezone, both types read the same and the query is fine.",
  },
  HM2046: {
    title: "text values collide under MySQL's collation",
    explanation:
      "A text column of a mysql source has values that MySQL treats as equal under the column's collation but whose bytes differ: 'West' and 'west', 'Wést' and 'West', or 'a' and 'a ' under a PAD SPACE collation. MySQL's default utf8mb4_0900_ai_ci ignores case and accents. Hatchmark groups, counts and filters the copied rows by their bytes, so it would show more groups, a higher distinct count and smaller filtered totals than MySQL's own SQL. build stops instead of showing different numbers. SQL Server's default collations and a BigQuery column with a collation such as 'und:ci' ignore case in the same way. Normalize the column in the source's query, such as SELECT LOWER(region) AS region, or make it case- and accent-sensitive, such as SELECT region COLLATE utf8mb4_0900_as_cs AS region (a binary collation such as utf8mb4_bin reaches DuckDB as BLOB). check reads no rows, so only commands that copy the rows report it.",
  },
  HM2047: {
    title: "cloud storage credential variable not set",
    explanation:
      "A csv, parquet or json source with a cloud storage path names the environment variables that hold its credentials in storage: key_id_env and secret_env for S3 and GCS, connection_string_env for Azure. One of them is not set or is empty. Hatchmark reads credentials only from the variables a source names, and from the machine's own identity only when storage sets credentials: ambient. Set the variable, for example in .env.",
  },
  HM2048: {
    title: "cloud storage refused access or found nothing",
    explanation:
      "Listing or reading a cloud storage path failed: the store refused the credentials (wrong key, a key without list or read permission, the wrong region or endpoint), or no object matches the path. A glob such as s3://bucket/orders/*.parquet must match at least one object.",
  },
  HM2049: {
    title: "cloud storage objects changed during the download",
    explanation:
      "Hatchmark lists the objects of a cloud storage path, downloads each one, and lists them again. An object's size, key or modification time changed in between, so the copy could mix old and new data. Run the command again once the writer has finished.",
  },
  HM2050: {
    title: "filter id is a reserved page parameter",
    explanation:
      "A filter's id is its query parameter in the page URL, and the page already reads some parameters for itself: theme picks light or dark. A filter with such an id would be ambiguous, so ?theme=light could mean either the colour theme or the filter's value. Rename the filter.",
  },
  HM2051: {
    title: "database query fails",
    explanation:
      "The database refused the query of a database source, so Hatchmark could not read its columns. The message carries the database's own error. A SQL Server query is read as SELECT * FROM (<query>) AS hm_q, with any WITH clause kept in front: it must be one SELECT that names every column, and it cannot end in ORDER BY without TOP or OFFSET. A snowflake query is read as SELECT * FROM (<query>) AS hm_q, so it must be one SELECT that names every column. A posthog query is read as SELECT * FROM (<query>), so it must be one SELECT that names every column, and its result must hold fewer than 50,000 rows: aggregate in the query when it holds more. A stripe query is DuckDB SQL over the synced tables (customers, subscriptions, invoice_lines, mrr_segments and the others the sources reference lists), read as SELECT * FROM (<query>). Run the query in the database to fix it.",
  },
  HM2052: {
    title: "column not open to queries",
    explanation:
      "A metric query (hatchmark query, or an agent's query tool) groups, filters or sorts by a column the project doesn't show. Queries reach only the columns a dashboard block groups, splits, maps or colours by, the columns a dashboard select, a segment or a metric filters on, and the columns query.columns in hatchmark.yaml adds per source (or \"all\" for every column of a source). This keeps columns such as emails out of answers unless the project opens them. The expected list names the columns the query can use.",
  },
  HM2053: {
    title: "no ambient cloud credentials",
    explanation:
      "A source with storage.credentials: ambient reads the credentials this machine provides, trying the sources of storage.chain in order: for S3 env (AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY), web_identity (AWS_WEB_IDENTITY_TOKEN_FILE and AWS_ROLE_ARN, as on EKS with IAM roles for service accounts), container (an ECS task role or EKS Pod Identity) and instance (the EC2 instance role through IMDSv2); for Azure env (a service principal in AZURE_TENANT_ID, AZURE_CLIENT_ID and AZURE_CLIENT_SECRET), workload_identity (AKS workload identity) and managed_identity. None of them offered credentials, or one whose settings are present failed: the message names each source and why. A source that fails stops the chain, so a broken identity never falls back to another one. Run where the identity exists, fix it, or list another source in storage.chain.",
  },
  HM2054: {
    title: "ambient credentials forbidden on this machine",
    explanation:
      "HATCHMARK_NO_AMBIENT_CREDENTIALS is set, so no source may read the credentials of the machine it runs on, and a source with storage.credentials: ambient cannot be read. It lets whoever builds another person's project keep that project from using the machine's roles. check warns and build stops. Name the credential variables in storage, or unset HATCHMARK_NO_AMBIENT_CREDENTIALS where the project is trusted.",
  },
  HM2055: {
    title: "cloud credentials expired during the download",
    explanation:
      "The temporary credentials of a source with storage.credentials: ambient expired before its objects were downloaded. Hatchmark gets them once per source and run, and does not renew them midway. Run the command again for fresh credentials. When a download takes longer than the credentials last, raise the role's maximum session duration, or set max_age so fewer runs download.",
  },
  HM2056: {
    title: "proxy or certificate settings do not work",
    explanation:
      "HTTPS_PROXY sends cloud storage and ambient credential requests to https:// hosts through an HTTP proxy, http_proxy does the same for http:// hosts and DuckDB extension downloads, NO_PROXY lists hosts reached directly (comma-separated host names, .domain suffixes, host:port, or *), and HATCHMARK_CA_FILE names a PEM bundle that replaces the system's trusted roots. They are read as curl reads them: https_proxy before HTTPS_PROXY, no_proxy before NO_PROXY, and http_proxy only in lower case. One of them failed: a proxy variable that a request needed is not an http:// URL, the proxy could not be reached, asked for authentication (407) or refused to CONNECT to the store, the bundle cannot be read, or a certificate did not verify against it. A proxy that inspects TLS needs its root certificate in the bundle.",
  },
  HM2057: {
    title: "unknown focus preset or country",
    explanation:
      'A world-countries map block\'s focus names a preset that does not exist, or lists a country that matches no country, could be several (such as "Congo" or "Korea"), or is listed twice. Presets are the UN M49 regions and sub-regions in lower case with hyphens (such as "europe", "western-asia", "south-eastern-asia", "latin-america-and-the-caribbean"), plus "eu27" and "mena"; hatchmark docs geo#focus-presets lists them with their sources. List countries by ISO 3166 code (FRA, FR or 250) or English name, each once.',
  },
  HM2058: {
    title: "focus on a map that cannot frame countries",
    explanation:
      "focus frames a set of countries on a world-countries map, with the land around them drawn faint. us-states maps and tile maps always show every region, so focus has no effect there. Remove focus, or on a us-states boundary map set geo: world-countries.",
  },
  HM2059: {
    title: "database API is limiting queries",
    explanation:
      "The database API (PostHog, Snowflake or Stripe) answered a query with 429 Too Many Requests. The message carries the server's reason and, when it sends one, how many seconds to wait. Run the command again after that time. A Stripe sync waits and retries on its own first, and stops only when the limit persists; it keeps what it stored, so the next run goes on from there. Set max_age on the source so builds within that time reuse the local copy instead of querying again.",
  },
  HM2060: {
    title: "brand logo not found",
    explanation:
      "brand.logo in hatchmark.yaml names a path that is not a regular file inside the project: the file is missing, is a directory, or is a link that leads outside the project. The path is relative to hatchmark.yaml.",
  },
  HM2061: {
    title: "brand logo is not a usable SVG",
    explanation:
      "brand.logo must be a well-formed XML document whose root is the svg element in the SVG namespace (xmlns='http://www.w3.org/2000/svg'), of at most 64 KiB, because it is inlined into every page. It is drawn as an image 20 px tall, so scripts and external references inside it never run or load. Export the logo as an optimised SVG, such as with SVGO.",
  },
  HM2066: {
    title: "favicon is not a usable image",
    explanation:
      "Every page links the icon files next to hatchmark.yaml: favicon.svg, favicon.png, favicon.ico and apple-touch-icon.png. One of them cannot be used: it is a link that leads outside the project, is larger than 256 KiB, or does not hold what its name says. favicon.svg must be a well-formed XML document whose root is the svg element in the SVG namespace (xmlns='http://www.w3.org/2000/svg'), with no script, event handler attribute (onload, onclick, ...), embedded document (foreignObject, iframe, embed, object) or javascript: link, because the icon is published as a file a reader can open on its own; styles and media queries are fine. The .png files must be complete PNG images and favicon.ico a complete ICO image whose images all lie inside the file. Export the icon again, or delete the file to build without it.",
  },
  HM2067: {
    title: "file is not used as a favicon",
    explanation:
      "A file next to hatchmark.yaml is named like an icon, such as favicon.jpg or Favicon.svg, but only favicon.svg, favicon.png, favicon.ico and apple-touch-icon.png, in lower case, are linked from the pages. Rename it to one of those names, converting it to SVG, PNG or ICO if needed, or delete it.",
  },
  HM2068: {
    title: "map category column in several sources",
    explanation:
      "A map's value names a column instead of a metric, so the map colours each region by that column's value, read from the source that has both the region column and this column. More than one source has both, so it is unclear which one the map reads. Rename the column in all but one source, or drop it from the sources the map should not read.",
  },
  HM2069: {
    title: "map category column holds numbers",
    explanation:
      "A map's value names a column instead of a metric, which colours each region by the column's value as a category. The column holds numbers, which read as amounts rather than categories. Define a metric over the column, such as its average or sum, and name the metric in value to colour the regions in classes; or store the categories as text.",
  },
  HM2070: {
    title: "cohort metric cannot be followed per entity",
    explanation:
      "A cohort block groups entities by the first period they have a row in and shows, for every later period, the metric over that cohort's rows as a share of its first period. That needs an aggregate metric with a time column that adds rows over each period: count_distinct of the entity (active customers, so the share is the share of the cohort still active), sum (revenue, so the share is revenue kept or grown against the first period) or count (orders). Ratios, formulas, SQL metrics, averages, medians, minimums, maximums and point-in-time metrics (over_time other than sum, active, trailing) have no such share. Pick or add a metric of that shape, such as a count_distinct of customer_id on the orders table.",
  },
  HM2071: {
    title: "cohort block names no entity",
    explanation:
      "A cohort block follows entities, such as customers or accounts, from the first period they appear in. With a count_distinct metric the entity defaults to the column it counts; a sum or count metric names no one, so the block needs entity: <column>, such as entity: customer_id for revenue retention by customer.",
  },
  HM2072: {
    title: "heatmap category in several sources",
    explanation:
      "A heatmap whose value names a column rather than a metric colours each cell by that column's value, read from the one source that has the x, y and value columns. When several sources have all three, the block can't tell which one to read. Define a metric over the source you mean and name it in value, or rename the column in the other sources.",
  },
  HM2073: {
    title: "heatmap category column holds numbers",
    explanation:
      "A heatmap whose value names a column colours each cell by its category, one colour per value, which suits text or yes/no columns such as status or plan. A column of numbers has too many values to tell apart by colour and is better read on a scale. Define a metric over the column, such as its sum, average or minimum, and name the metric in value.",
  },
  HM2062: {
    title: "unknown page in nav",
    explanation:
      "nav in hatchmark.yaml lists a page that is neither a dashboard in dashboards/<name>.yaml nor a report in reports/<name>.md. Pages are listed by name, the file name without its extension. Fix the name, or remove the entry; every page nav leaves out still appears, after the ones it lists.",
  },
  HM2063: {
    title: "page listed twice in nav",
    explanation:
      "nav in hatchmark.yaml lists the same page more than once, so it is unclear where the page goes and what it is called. A page appears once in the navigation, at its first entry. Remove the other entries.",
  },
  HM2064: {
    title: "ungrouped page after a group in nav",
    explanation:
      "nav in hatchmark.yaml lists a page on its own after a group. Pages without a group are drawn first and without a heading, so one placed after a group would read as part of that group. Move it above the first group, or into a group.",
  },
  HM2065: {
    title: "page left out of nav",
    explanation:
      "nav in hatchmark.yaml does not list a dashboard or report. It still appears, so nothing disappears: under a last group called Other when nav has groups, or at the end when it does not. Add it to nav where it belongs.",
  },
  HM2074: {
    title: "source path leads outside the project",
    explanation:
      "A source path in hatchmark.yaml names a file inside the project, but a link on the way, the file itself or a folder it is in, leads outside the project folder. Hatchmark reads data only from inside the project, so a project from someone else can't read other files on your computer. The source is not read. Copy the data file into the project, or point the source at a file inside it. Links that stay inside the project keep working.",
  },
  HM3001: {
    title: "missing required property",
    explanation:
      "A required property is missing. In hatchmark.yaml every setting is required so the file states what will happen; the fix adds the default value and is safe to apply.",
  },
  HM3002: {
    title: "unknown property",
    explanation:
      "The object has a property the spec does not define. Spec objects are closed so typos fail loudly instead of being ignored. The valid properties are listed.",
  },
  HM3003: {
    title: "wrong type",
    explanation:
      "The value has the wrong type, such as a number where a string is expected. YAML reads an unquoted 2026, 1.5 or true as a number or boolean; where the spec expects a string, the fix quotes the value as written.",
  },
  HM3004: {
    title: "invalid value",
    explanation:
      "The value is not one of the allowed options, which are listed. A fix is offered for a likely typo; it is marked safe only when the difference is letter case.",
  },
  HM3005: {
    title: "value out of range or malformed",
    explanation:
      "The value has the right type but breaks a limit: a length, a range, a pattern or a format.",
  },
  HM3007: {
    title: "conflicting properties",
    explanation:
      "Two properties that cannot be used together are both set, or a combination of values is not supported, such as sort or limit on a time bar, or two period filters on one dashboard.",
  },
  HM3008: {
    title: "list default on a single-value select",
    explanation:
      "A select filter without multiple: true picks one value, but its default is a list, so the page would open on a state the filter cannot show. Write the one value without brackets, set multiple: true to allow several values, or remove the default to show everything. A one-item list has a safe fix that unwraps it.",
  },
  HM3009: {
    title: "invalid date or time in a filter",
    explanation:
      'A filter on a metric\'s time column compares with a date or a time, written in strict ISO 8601 so it means the same everywhere. A day is YYYY-MM-DD, zero-padded ("2026-02-01", not "2026-2-1"), and means that whole day in the project time zone. A time is YYYY-MM-DDTHH:MM or YYYY-MM-DDTHH:MM:SS with up to 6 decimals: with Z or an offset such as -05:00 it is that exact moment, without one it is wall-clock time in the project time zone. The fix rewrites a near miss (unpadded parts, a space instead of T) into the strict form; read it before applying.',
  },
  HM3010: {
    title: "expression syntax error",
    explanation:
      "A formula, row expression or per_entity expression cannot be parsed, uses something its kind does not allow (strings and comparisons are row and per_entity only), or puts a condition where a value belongs. Formulas: + - * /, parentheses, numbers, metric names, coalesce, min, max, abs. Row expressions add columns, 'strings', null, comparisons, and, or, not, greatest, least, if, is_null, date_diff and match. per_entity expressions use current and prior. The diagnostic points at the offending characters.",
  },
  HM3011: {
    title: "series in more than one group",
    explanation:
      "A series takes its colour from the one group it belongs to, so it can be listed in only one group, once. Remove the repeat, or merge the groups.",
  },
  HM3020: {
    title: "Markdown a text block does not draw",
    explanation:
      'A text block draws paragraphs, - and 1. lists, **bold** and [links](url), so every text card on a page looks the same. Headings, images, tables and raw HTML are errors: the card title is the block\'s "title", numbers by category belong in a table block, and HTML would not follow the theme. Escape a character you mean literally with a backslash, such as \\< or \\#.',
  },
  HM4001: {
    title: "percent of total on a non-additive metric",
    explanation:
      "A share of the total only makes sense when the parts add up to the total. This covers percentOfTotal in a table, bar or area charts stacked to 100% (stack: percent), and pie and donut blocks. Averages, distinct counts, medians, ratios, non-linear formulas and SQL metrics declared additive: false do not; neither does a formula with a constant term (a + 1000 adds 1,000 to every group but once to the total), nor a sum read with over_time min or max (each group can peak on a different date). Point-in-time sums such as balances do, at one instant. Remove the metric from percentOfTotal, stack it with stack: true or not at all, show it in a bar chart instead of a pie or donut, or show the additive metric it is built from.",
  },
  HM4002: {
    title: "block type not built yet",
    unsupported: true,
    explanation:
      "The block's type is valid in the spec, but this version of Hatchmark does not build it yet, so the dashboard is built without it and it does not appear on the page. Keep the block and it will appear once its type is built.",
  },
  HM4003: {
    title: "additive metric does not add up",
    explanation:
      "A SQL metric declares additive: true, but in a table the rows add up to a different number than the total, which Hatchmark recomputes from all rows. The total is still right; a percent of total or an in-browser filter that sums rows would not be. Distinct counts, averages and ratios are not additive: set additive: false, or rewrite the SQL as a sum or count.",
  },
  HM4004: {
    title: "float values beyond the accuracy limit",
    explanation:
      "Floating-point columns (DOUBLE or FLOAT, such as CSV numbers with a decimal point) are added in a fixed order with compensated summation, and every result keeps 15 significant digits. That is accurate within limits, and this warning names where they are crossed; NaN and infinite values are left out of both checks. Input: a metric sums or averages a column that holds a value larger than 1e15 in magnitude, so small values next to very large ones can be lost; the result is still the same on every run. Store the values in a smaller unit, as DECIMAL (Parquet), or keep very large and very small values in separate columns. Result: a value a block reads for a float sum or average (the average itself, not the sum behind it), or for a SQL metric whose result is floating-point (such as the SUM or MAX of a DOUBLE column), reaches 1e13 in magnitude in some group (including groups a limit hides), time bucket or total, where 15 significant digits no longer hold cents (10,000,000,000,000.00 needs 16). The warning names the metric and the block. Store the values in a larger unit, such as thousands, or as DECIMAL (Parquet), which stays exact. The check skips a SQL metric whose result is an integer or DECIMAL, but that type alone does not make it exact: CAST(sum(amount) AS DECIMAL(38, 2)) adds DOUBLE values first. Store amounts as DECIMAL in the source and sum them as DECIMAL.",
  },
  HM4005: {
    title: "different currencies added",
    explanation:
      "A formula adds, subtracts or chooses between (coalesce, min, max) metrics whose formats name different currencies; multiplying by a number, unary minus and abs keep a metric's currency. A formula whose format names another currency than its operands is reported too, since a format changes the label, not the amounts. Convert one of them first, with an as-of lookup on a rates table and a row expression such as amount * fx_rates.rate, so both are in one currency.",
  },
  HM4007: {
    title: "snapshot summed over time",
    explanation:
      'The source is declared a snapshot table ("snapshot" in hatchmark.yaml): each date holds the full state, so adding rows over a period counts every snapshot again (thirty daily snapshots make a month thirty times too large). Every aggregate on it, or on a lookup source whose base it is, must read one snapshot date at a time: "time" is the snapshot column and "over_time" is "last" (the value at the end of each period), "first", "avg", "min" or "max". No time, another time column, trailing or active would add snapshots too, and entity would carry a key missing from a snapshot forward. A SQL metric gets a warning, since it cannot set over_time yet.',
  },
  HM4008: {
    title: "per_entity needs a point-in-time sum or count",
    explanation:
      "per_entity reads one metric for each entity at two instants. That metric must be an aggregate with sum or count that is read at an instant (over_time last or first, active, or trailing), so each entity has one value at each instant; over_time avg, min and max summarise many dates and have none.",
  },
  HM4009: {
    title: "flow combined with a point-in-time value",
    explanation:
      'A ratio or formula combines a metric summed over each period (a flow, such as revenue) with one read at an instant (such as a balance, an active count or a trailing window). The result would change meaning with the grain: a month of revenue is not comparable with a balance, and a week of it even less. Give the flow a "trailing" window so it is read at an instant too.',
  },
  HM4010: {
    title: "source behind the as-of date",
    explanation:
      "A source is complete only through a moment more than a day before the dashboard's as-of instant, so its metrics end early or look like a drop. A source's horizon is the latest value of the time column its metrics use, over all rows, ignoring filters; a date column is complete through the end of its latest date. Check that the export is current, or set \"freshness\" on the source: {lag: {days: 1}} when the newest day is still filling, {column: exported_at} to measure another column, or {through: as_of} for a sparse source that is complete whenever the build runs.",
  },
  HM4011: {
    title: "nothing to resolve latest_data from",
    explanation:
      'period.asOf is "latest_data" or "latest_common_data", which resolve to the newest or the oldest source horizon, but no source can vote: the dashboard\'s metrics have no time column, their time columns are empty, or every source says {through: as_of}. Set period.asOf to a date, or give a source a freshness rule with a column or a date. A page on which no block reads data has no as-of date and builds without one (HM4029).',
  },
  HM4012: {
    title: "data after the build machine's clock",
    explanation:
      "A source has rows more than a day after the clock of the machine that ran the build, such as a typo in a year or scheduled entries. With latest_data they move the as-of date into the future. The clock is only used for this warning; it never changes the output, so builds stay reproducible. Fix the rows, or set period.asOf to a date.",
  },
  HM4013: {
    title: "empty window",
    explanation:
      "A block's window starts at or after the horizon of every source it reads, so it has no data to show: a KPI would be empty and a chart would have no points. Pick a range that ends after the data does, or set period.asOf to a date the data covers.",
  },
  HM4024: {
    title: "no complete day yet",
    explanation:
      "An explicit {start, end} range names whole days, so every block reads it in whole days ending at the last complete day of its data. Its window has begun, but its first day isn't complete yet, so it shows no value rather than 0. It fills in once a day is complete. Set period.asOf to an earlier date to show a complete day instead.",
  },
  HM4025: {
    title: "too many filter combinations",
    explanation:
      'A built page computes every combination of its select and segment filters ahead, so each choice a reader makes shows exact numbers without a server: "All" and each value of a select filter (a multiple select adds up its other sets of values in the browser), times every combination of segments. It builds at most 256 combinations; past that the build is too slow and the page too heavy. The message counts each filter\'s choices. Filter on a column with fewer values, or move the filter to a dashboard with fewer filters. A multiple select whose filter reaches a query with no time column, or reads numbers in one source and text in another, cannot add up its sets, so it builds every set (2^n choices with All); drop multiple: true there.',
  },
  HM4026: {
    title: "many filter combinations",
    explanation:
      'A built page computes every combination of its select and segment filters ahead, and each combination is a full run of the dashboard with its own period presets. Past 16 combinations, build warns with the count, such as "builds 64 states": the build takes that many times longer and the page carries that many copies of its data. A select of 63 values alone has 64 choices. Filter on a column with fewer values, or split the page into dashboards with fewer filters. Past 256 combinations build stops (HM4025).',
  },
  HM4027: {
    title: "category pick left out",
    explanation:
      "A reader can pick a category in a block that groups by a column (a bar, a pie slice, a bar list or table row, a map region), and every other block whose table has that column filters to it. A built page computes the other blocks ahead for each value it can pick, in every combination of its header filters, so each pick shows exact numbers without a server. It builds at most 256 states in all, and the picks must fit the page weight budget beside the rest of the page; past either, build leaves out the columns with the most states first and names each one with the states or the size it would need, and their blocks show their categories without a pick. Values that only show once another value is picked are built after them, and when they pass 256 states build names how many picks of each column it left out. Show fewer values in those blocks (a limit), add a select filter on the column so readers filter by it from the header, or move blocks to another dashboard.",
  },
  HM4028: {
    title: "select option matches no row",
    explanation:
      'A select filter with options offers exactly those values, and each one filters every block whose table has the column. An option that no row of the column holds, such as a value spelled differently in the data ("Euro Area" for "Euro area"), shows empty blocks when a reader picks it. Write each option as the column holds it, or remove it.',
  },
  HM4029: {
    title: "period on a page that reads no data",
    explanation:
      'The page sets a period or a period filter, but no block on it reads data: it holds only text without metric references, or every block that reads data is left out. Such a page has no as-of date, so it builds without a period caption, a "Data through" line or a period control, and the period has no effect. Remove the period, or add a block that reads data.',
  },
  HM4032: {
    title: "nothing to answer",
    explanation:
      "A query, from hatchmark query or the MCP server, asked about a block of a dashboard on which no block reads data, such as a page of text notes, or one whose every block that reads data is left out (HM4023). Such a page has no as-of date, so its blocks have no answer unless the query sets a fixed as_of date. A block on a dashboard where any block reads data, a text block included, is answered with that dashboard's as-of date: its fixed date, or the date its data resolves to, even when none of its metrics has a time column. Ask about a metric, or about a block of a dashboard that reads data.",
  },
  HM4014: {
    title: "partial bucket shown as complete",
    explanation:
      'A time series with incomplete: show draws its last bucket like the others, but the data covers only part of it, so a flow metric (a sum or count over the bucket) reads low there. Leave incomplete at "mark" to show it as in progress, or set "hide" to leave the bucket out.',
  },
  HM4015: {
    title: "snapshot missing from a period",
    explanation:
      "A metric with over_time last, first, avg, min or max reads a snapshot table one snapshot at a time. A complete period of a time series with no snapshot of the source in it shows no value (a gap), never 0, and a period whose latest snapshot is before its last day shows the value as of that earlier snapshot. Both usually mean a nightly load was missed. Load the missing snapshots, or show the series at a coarser grain. The warning comes from the source's snapshots, whatever the dashboard's filters keep.",
  },
  HM4016: {
    title: "timestamps without an offset",
    explanation:
      'A source has timestamps without a time zone offset. Hatchmark reads them as UTC, but the project\'s time zone is not UTC, so if they are local times every bucket and window is shifted by the offset. Set "timezone" on the source to the zone the timestamps were written in, or export them with an offset.',
  },
  HM4019: {
    title: "evaluation-time lookup on a metric that is not point-in-time",
    explanation:
      "An as-of lookup with at: $evaluation picks each key's row at the instant a point-in-time metric is read, such as the exchange rate on the last day of a month for a balance. A flow sums rows over a period and a static metric has no instant, so there is no single evaluation instant to pick the row at. Join at each row's own time instead (at: <time column>), or read the metric at an instant (over_time, active or trailing).",
  },
  HM4020: {
    title: "target does not cover the window",
    explanation:
      "A block shows a target, but the target has no value for some of what the block reads: a KPI or category window that starts or ends outside the target's buckets or crosses a bucket the target leaves out, a point-in-time window that ends before the first or after the last target value, or time buckets with no target. Where it does not cover, the block shows no target rather than a partial one. Add the missing target values, or pick a range the target covers.",
  },
  HM4021: {
    title: "target hidden under a filter or segment",
    explanation:
      "A target applies only to the rows it was set for. When a dashboard's select filter keeps some values of a column and the target's table has no such column (inline values have no columns), or a segment toggle is on and the target's table lacks the segment's columns, the block cannot filter the target with its numbers, so it hides the target and says why. A target that lists its segments is shown only while no other segment of the toggle is on. check warns ahead of time. Give the target's table the column, or list the target's segments.",
  },
  HM4022: {
    title: "flow target prorated by days",
    explanation:
      "Informational. A flow target set per month (or another grain) is shown at a finer grain or over a window that starts or ends inside one of its buckets, so the bucket counts in proportion to its days inside: a $31,000 January target is $7,000 for a week of January. Set prorate: none on the target to show it only at its own grain and coarser ones.",
  },
  HM4023: {
    title: "metric primitive not evaluated yet",
    unsupported: true,
    explanation:
      "check accepts these metric features, but this version does not compute them yet: per_entity metrics; the value, entity, active, trailing and scale options; a metric on a lookup source or with an in_table filter on a lookup source; a segment whose in_table filter uses a lookup source; a metric on a snapshot source unless it is an aggregate with a time column and over_time last, first, avg, min or max; and a ratio or formula over any metric that uses one of these. check and build both warn with this code, and build leaves out each block that shows such a metric rather than computing it as a plain sum, which would show a wrong number. The block appears once Hatchmark computes the feature. A target whose table is a lookup source is not computed yet either: the block keeps its numbers and shows no target, with this warning at its target.",
  },
  HM4030: {
    title: "test failed",
    explanation:
      "hatchmark test read a value that differs from what a test pins. For a metric test (tests in metrics/<name>.yaml), the value is the metric over the test's window, or at the end of its at date, with its where filters and segments, read the way a dashboard reads it; the diagnostic gives expected, actual and the difference. With no tolerance both sides must be equal after rounding half away from zero to 6 decimals; with tolerance their difference may be at most that much. For a row-count test (tests under a source in hatchmark.yaml), the number of rows that match where is below min or above max. If the data or the definition changed on purpose, update the test; the fix that rewrites expect is unsafe, so say that you changed a pinned number.",
  },
  HM4031: {
    title: "test reads past the data",
    explanation:
      "A metric test's window, or its at date, ends after the newest data of a source the metric reads, so the value can still change as data arrives. Move the test to a period the data fully covers, or swap in a fixture with data.",
  },
  HM4040: {
    title: "default business definition",
    explanation:
      "Informational. The file relies on a default for a choice that differs between companies: where weeks, quarters and years start, whether a time series starts at the start of its first bucket (edges), how buckets the data does not fully cover are shown (incomplete), which source horizon a dashboard ends at (period asOf), how complete a source is through its newest date (freshness), whether an interval ending exactly at a bucket end still counts in that bucket, which instant gives an entity its group, how a flow target splits at a finer grain (prorate), how a point-in-time target moves between its values (path), or what over_time avg averages (the snapshots present in each period). The note names the default and the option that changes it. Setting the option explicitly, even to its default value, silences the note; over_time avg has no option yet, since calendar-day averaging is not available, so its note stays. Human output folds these notes into one line per file; the JSON report lists them all.",
  },
  HM4060: {
    title: "stacked metrics do not add up",
    explanation:
      'A stacked bar or area chart draws each series on top of the previous one, so the height of the stack reads as a total. That holds only when the series add up: sums and counts of one unit. A split metric that is an average, a distinct count, a ratio or a min or max over time has segments that do not add up to its total (two regions\' average order values summed are not an average order value). Hatchmark still shows the real total in the tooltip, but the stack height is meaningless. Remove "stack" to draw grouped bars or separate lines, or stack the additive metric the value is built from.',
  },
  HM4062: {
    title: "stacked metrics in different units",
    explanation:
      "A stacked or 100% stacked chart adds its series into one total, so every series must be in the same unit: revenue in dollars and order counts, or revenue in USD and in EUR, cannot be added, and a share of such a total means nothing. Set stack: false to draw the metrics side by side, show them in separate charts, or stack metrics of one unit (convert currencies in the metric first).",
  },
  HM4061: {
    title: "negative values in a part-of-whole chart",
    explanation:
      "A chart stacked to 100%, a pie or a donut shows each value as a share of a whole, which only works when every part is zero or more: a negative part makes the others add up to more than 100%. A 100% stacked bar is still drawn, with negative shares below zero. A 100% stacked area draws each part as its share of the positive values and a negative part at zero, so its axis stays at 0–100% and a bucket with no positive part draws nothing, and its tooltip keeps the real values and shares. The warning names the series, also when only a filter value or a picked category has negative values. A pie or donut leaves negative and zero categories out, takes shares of the positive values, lists what it left out under the chart and still states the real total. Use stack: true, grouped bars or a bar chart, which show negative values honestly, or filter the metric to values that cannot be negative (such as gross revenue instead of net).",
  },
  HM5050: {
    title: "text block longer than its budget",
    explanation:
      "A text block sits among charts, so it keeps to a length the page can hold. A lede (style: lede) is the page's one finding: one or two sentences of at most 140 characters in one paragraph. A note (the default style) holds about five list items: at most 7 paragraphs or list items and 600 characters of visible text, which fills a default-height row beside a chart at 1280 px. Each {{metric}} counts as 5 characters. Keep the points a reader needs next to the charts, and split a longer note into two text blocks.",
  },
  HM5051: {
    title: "text card taller than the cards in its row",
    explanation:
      "Cards in a grid row share one height, so a text card taller than the cards beside it stretches every card in the row and leaves empty space under each one. Hatchmark estimates the card's height at a 1280 px wide page, or, beside the navigation sidebar, at the width a 1440 px window leaves the page, from the bundled font metrics: the title and every paragraph and list item, wrapped at the card's width or 70 characters, whichever is narrower, with each {{metric}} drawn as a typical value. Build compares that with the other cards in the row once the data is known: tables by their rows, and line, area, scatter and vertical bar charts as drawn at the card's width, including a readout above a narrow chart. Rows with KPIs, horizontal bars, split charts, faceted charts, grain switches, pies or maps are not checked, nor are rows with a chart whose title wraps, or charts on report pages. It warns when the text is more than 8 px taller than every other card in the row. Shorten the text, give it a wider span, or move it to its own row with span: 12.",
  },
  HM5052: {
    title: "text block narrower than 4 columns",
    explanation:
      'A text block has "span" 1, 2 or 3. Prose that narrow breaks every few words, so Hatchmark draws it 4 columns wide anyway and the grid row reflows around it. Set "span" to 4 or more; the fix sets it to 4 and is safe. For a few words beside a chart, put them in that chart\'s "title".',
  },
  HM5053: {
    title: "lede that does not open the page",
    explanation:
      'A text block with style: lede is the large headline sentence of a page, so it is its first block, and a page has one. Move the lede to the top of "blocks", or set style: note (the fix, marked unsafe because the text then draws at body size).',
  },
  HM5054: {
    title: "number typed into a text block",
    explanation:
      "A currency amount or a percentage written into a text block's markdown, such as $1.2M or 12%, stays the same when the data changes or the reader picks another period or filter, so the text soon disagrees with the charts. Insert the value with a reference instead: {{revenue}}, {{revenue.previous}}, {{revenue.change}} or {{revenue.change_pct}} take the number from the same query as the KPI of that metric and format it with the metric's format. Dates, years and plain counts such as 3 regions are not flagged.",
  },
  HM5055: {
    title: "a reference compares differently from the KPI of the same metric",
    explanation:
      "A reference such as {{revenue.change_pct}}, in a text block or a block title, compares with the dashboard's period.compare, except in a KPI's own title, which compares with that KPI's compare when it sets one. A kpi block of the same metric that compares differently shows a different previous value and change, so the page states two changes for one metric. Give both the same comparison, or say in the words which comparison they use.",
  },
  HM5060: {
    title: "table wider than the printed page",
    explanation:
      "hatchmark render prints a PDF at the paper's width. A table that does not fit is shrunk to as little as 80% of its size; this table is wider even then, so the PDF leaves out the columns that do not fit, whole, and names them under the table. Print with --landscape, show fewer metrics or columns in the table, or shorten its labels.",
  },
  HM5061: {
    title: "block taller than a printed page",
    explanation:
      "hatchmark render keeps every card on one page of the PDF. This block is taller than a page, so the browser splits it across two pages. Give the block a smaller height, such as height: compact, or split it into two blocks. A table card on its own is exempt: it splits between rows, repeats its column headings on every page and prints its total once, at the end. A group that holds a table is not exempt.",
  },
  HM5070: {
    title: "too many cohorts",
    explanation:
      "A cohort grid draws at most 36 cohorts: past that each row is too thin to read and the page gets heavy. The dashboard period holds more periods at the block's grain (a year of weeks has 52), so Hatchmark kept the latest 36 and left the older ones out; the warning says how many, and the card says so too. The numbers of the cohorts shown are unaffected. Use a coarser grain, such as month instead of week, or a shorter dashboard period.",
  },
  HM5080: {
    title: "KPIs leave most of their row empty",
    explanation:
      "Cards in a grid row share one height. A KPI strip, or a group that holds only KPIs, beside a taller line, area, scatter or vertical bar chart stretches to the chart's height, and its figures sit at the top of a mostly empty card. Hatchmark draws what the spec says, so it warns instead of changing the layout: at 1440 px, or beside the navigation sidebar at the width a 1440 px window leaves the page, it estimates the KPIs' height from the theme (label, figure, note, sparkline and target of each, stacked or side by side as drawn) and warns when they fill less than a third of the row's height. Cards whose height depends on the data, such as tables, maps and horizontal bars, are not counted in the row's height. The help lists the changes that would fill the row, each with its spec change: stack the KPIs (direction: column on their group, or a group with direction: column around them), turn on their sparklines (sparkline: true on each KPI), or give them a row of their own (span: 12 on the group, or a group with span: 12 around them). Stacking and sparklines are listed only when they would fill at least a third of the row, and sparklines only when every KPI without one has a metric with a time column.",
  },
  HM5081: {
    title: "KPI label wraps past two lines on phones",
    explanation:
      "On phones a KPI shows its label on up to two lines, in a tile of the two-column strip and in a row, and ends a longer label with an ellipsis; the full label stays available as the element's title. A label is the KPI's title, or its metric's label when the KPI has none. Shorten it so it fits in two lines.",
  },
  HM5010: {
    title: "too many slices",
    explanation:
      'A pie or donut asks for more than 6 slices with "limit". Angles are hard to compare, and thin slices get colours that are hard to tell apart (the palette has 8). Keep "limit" at 6 or fewer, so the smaller categories join one "Other" slice, or show the categories as a horizontal bar chart with "limit", which compares any number of them by length.',
  },
  HM5011: {
    title: "Other is the largest slice",
    explanation:
      'A pie or donut groups the categories past "limit" into "Other", and here Other is larger than every slice shown, so the chart mostly says "other". The data has many small categories; show them as a horizontal bar chart with "limit", group them into fewer categories in the data, or raise "limit" up to 6.',
  },
  HM4063: {
    title: "Other row or shares cannot be computed for a metric",
    explanation:
      'A table with other: true folds the rows past its limit into one Other row, recomputed from the parts of those rows: sums and counts add up, min and max take the extreme, averages divide the summed sum by the summed count, and ratios divide two such metrics. Distinct counts, medians, SQL metrics declared additive: false and sums read with over_time min or max cannot be folded without the rows themselves (two rows can share a customer), so the Other row shows "—" for the metric. An additive SQL metric that gives a number other than 0 over no rows runs its SQL over the folded rows instead, and shows "—" only if that query fails. Any Other whose folded rows include an infinite or NaN value, or whose sum overflows, runs the SQL over those rows too. The total and subtotals are still recomputed from all rows and stay right. Remove "other" to show the rows past the limit as a count in the note instead, or show a foldable metric in this table. Informational on a stacked chart (stack: true or percent): a SQL metric that gives a number other than 0 over no rows, or whose value over no rows could not be computed, shows that number for a segment whose rows have only NULL inputs, and no share can tell it from a real value, so the chart shows no shares; values and totals stay in the tooltips. To show shares, make the SQL give 0 or NULL over no rows, or show the metric unstacked.',
  },
  HM4070: {
    title: "scatter points left out for a missing value",
    explanation:
      "A scatter block draws one point per category at its x and y values. A category whose x or y is undefined (no rows in the window for a ratio's denominator, a division by zero, a SQL metric's NULL) has no position, so it is left out of the plot; the warning says how many, and the card subtitle repeats it. The numbers of the other points are unaffected. Pick metrics defined for every category (a sum or count is 0, never undefined), narrow \"by\" to categories that have the data, or accept the gap.",
  },
  HM4071: {
    title: "negative bubble sizes",
    explanation:
      'A scatter block\'s "size" metric sets each point\'s area, which cannot be negative. Points whose size is negative (or undefined) are drawn at the smallest size, so they look like small positive values; the tooltip still shows the real number. Size by a metric that is zero or more, such as gross revenue or orders instead of net revenue or growth, or remove "size" and show the signed metric on an axis.',
  },
  HM4072: {
    title: "scatter category split by its colour",
    explanation:
      'A scatter block with "color" draws one point per combination of its "by" and "color" values, each computed from its own rows. When a category has rows under more than one colour value, such as a country listed under two regions, it becomes several points with the same label, and each shows only part of the category. Colour by a column with one value per category, such as a region for a country, clean the data so each category has one colour value, or plot by a finer column.',
  },
  HM4090: {
    title: "waterfall metric cannot bridge",
    explanation:
      "A waterfall draws its metric at the start of the period, one bar per step on a running total, and the metric at the end. That needs a metric with a value at an instant (point-in-time, such as ARR, a balance or open subscriptions) and steps that are changes over the period (flows, such as new or churned ARR summed from a table of changes). Every bar also adds to or takes from the running total, so the metric and each step must add up across rows: sums and counts. An average, a median, a distinct count, a ratio or a min or max over time does not, so the bars would not lead from the start to the end. The ends must also be the balance at each boundary: a snapshot table read with over_time first or avg gives the first or average snapshot of the period instead, so read it with over_time last. Bridge a point-in-time sum or count, and give it flow steps built from the same rows.",
  },
  HM4091: {
    title: "waterfall steps in different units",
    explanation:
      "A waterfall adds each step to the running total of its metric, which only means something when they share one unit: one currency, or plain numbers. Bridge with steps in the metric's own unit, such as new, expansion, contraction and churned ARR in dollars for ARR in dollars.",
  },
  HM4092: {
    title: "waterfall steps do not explain the change",
    explanation:
      'A waterfall reads its metric at the start and the end of the period from the data, and its steps over the period, and the start plus the steps does not equal the end. Hatchmark never adjusts a number to close the gap: it draws the difference as its own "Unexplained" bar and states it in this warning. The steps miss a kind of change (such as reactivations or price changes), count something twice, or read rows the metric does not (different filters, a source that is less complete, rows that change after the fact). Add the missing step, or align the filters of the metric and its steps.',
  },
  HM4093: {
    title: "funnel step is not a count",
    explanation:
      "A funnel shows how many reach each step and what share of one step reaches the next, which needs every step to count something: an aggregate or SQL metric that is a sum, a count or a distinct count, such as sessions, users or orders. An average, a median, a ratio, a percentage, a formula, or a snapshot read with over_time avg, min or max is not a number of anything, so a share of it means nothing. A SQL metric is checked by its expression: one that starts with avg, median or a quantile is rejected, and any other is taken as a count. Count each step, such as count_distinct of user_id over the step's events.",
  },
  HM4094: {
    title: "funnel steps in different units",
    explanation:
      "A funnel divides each step by the step before it, which only means something when they count in one unit. A step in dollars next to a step in sessions gives a share that is neither. Count every step in one unit, such as sessions or users.",
  },
  HM4096: {
    title: "map region with several categories",
    explanation:
      "A category map colours each region by the value its rows have in the category column. Some region has rows with two or more values, after filters and picks, so the map draws the value most of its rows have (on a tie, the first in sort order). Rows with a blank value don't count; a region whose rows are all blank is no data. Give each region one row, or one value across its rows, such as a status per country rather than a status per country and year.",
  },
  HM4095: {
    title: "funnel step without a time column",
    explanation:
      "A funnel reads every step over the dashboard's period, so each share compares counts from the same days. A step whose metric has no time column counts every row it has ever had, while the other steps count only the period, which makes its share meaningless. Give the step's metric a time column.",
  },
  HM4098: {
    title: "select value written as an unquoted number",
    explanation:
      'YAML reads a default or an option written as a number as a number, and some numbers differently from how they are written: 1.0 is the number 1, 1e3 is 1000 and -0 is 0, and a number keeps about 16 digits, so 1.000000000000000001 is 1. A select filter on a text column compares the value as text, and one on an integer or DECIMAL column compares every digit, so the page would open on, or offer, another value than the one in the file. Check and build stop when a default would change this way, or an option on an integer or DECIMAL column, and warn about an option on a text column, which keeps the value it reads as. Quote it, such as default: "1.0" or options: ["1.0", "1e3"], to keep it exactly as written.',
  },
  HM4099: {
    title: "select default matches no row",
    explanation:
      'A select filter opens on its default, and every block whose table has the column shows only the rows that hold it. A default that no row of the column holds, such as a value spelled differently in the data ("Euro Area" for "Euro area") or a DECIMAL with more digits than the default (1.000000000000000001 for a default of 1), opens the page on empty blocks. Write the default as the column holds it, or remove it.',
  },
  HM4097: {
    title: "heatmap cell with several categories",
    explanation:
      "A heatmap coloured by a column draws one category per cell, but this cell's rows hold more than one value of the column. The cell takes the value with the most rows (on a tie, the one listed first in the key), and its tooltip says how many rows hold another. Colour by a column with one value per pair of x and y, or put a finer column on an axis.",
  },
  HM4041: {
    title: "metric needs a preset",
    unsupported: true,
    explanation:
      'Informational. A period filter offers custom ranges, which a static page computes in the browser by adding up day-grain aggregates. Distinct counts, medians, SQL metrics not declared additive, and additive SQL metrics that give a nonzero value over no rows (such as coalesce(sum(amount), 99)) or whose value over no rows could not be computed cannot be added up that way, so for a custom range the page shows them as "—" and says to pick a preset; every preset is computed exactly at build time. Live custom ranges come with hatchmark serve. Set custom: false on the filter to offer presets only.',
  },
  HM4080: {
    title: "exact decimal read as a float",
    explanation:
      "A metric aggregates a NUMERIC or DECIMAL column of a database source that the database driver delivers as DOUBLE: a PostgreSQL numeric without a precision, or a NUMERIC or DECIMAL with more than 38 digits. Hatchmark then sums it with the float rules (HM4004): correct to 15 significant digits, so cents can drift once totals near 1e13. Declare the column with a precision of 38 digits or less, such as numeric(18,2), or cast it in the source's query, such as SELECT amount::numeric(18,2) AS amount FROM orders.",
  },
  HM5001: {
    title: "too many points per series",
    explanation:
      "A time-series block draws more than 1,000 buckets per series at one of its grains, such as day grain over several years. The chart stays correct, but the points are too dense to read and the page gets heavy. Use a coarser grain, list it in grains, or shorten the range.",
  },
  HM5020: {
    title: "both scatter axes show the same metric",
    explanation:
      'A scatter block with the same metric on "x" and "y" puts every point on one diagonal line, which shows nothing a bar chart would not. A scatter plot compares two different measures per category, such as orders against average order value. Put another metric on one of the axes, or use a bar block for one metric by category.',
  },
  HM5021: {
    title: "bubble size repeats an axis",
    explanation:
      'A scatter block\'s "size" names the same metric as "x" or "y", so the bubble area encodes a number the point\'s position already shows, and the larger points draw the eye to the same thing twice. Size by a third metric (revenue against orders and average order value), or remove "size" to draw plain dots.',
  },
  HM5040: {
    title: "sum or count on a filled map",
    unsupported: true,
    explanation:
      "A map block colours each region by its value. A sum or a count (revenue, orders, customers) is largest where the most people or customers are, so the map mostly repeats a population map: California, Texas and New York, or the United States, China and India, come out darkest whatever the business does. Map a rate instead: a ratio metric such as revenue per customer, orders per store or conversion rate, which compares regions of any size. The paired bar list still shows the totals. To show the totals themselves, set shape: symbols, which draws a circle on each region with its area proportional to the value, so a large total reads as a large circle rather than a dark region.",
  },
  HM5041: {
    title: "rows that match no map region",
    explanation:
      "Some values in the map block's \"region\" column match no region of its geography, so their rows are not on the map, in the bar list or in the totals. Hatchmark matches ISO 3166 alpha-2, alpha-3 and numeric codes, USPS codes, FIPS codes, ISO 3166-2 codes such as US-CA, and common English names, ignoring case, accents, punctuation and spacing. The warning lists each unmatched value with its number of rows and the closest regions. Fix the values in the data (or in the source's SQL), or filter those rows out on purpose. hatchmark build --json and hatchmark check --json carry the full match report: which values joined which region, and which did not and why.",
  },
  HM5042: {
    title: "ambiguous map region",
    explanation:
      'A value in the map block\'s "region" column could name more than one region, such as "Congo" (Republic of the Congo or the Democratic Republic of the Congo) or "Korea" (South or North Korea). Hatchmark never guesses, so those rows are left out like unmatched rows; the warning lists the candidates. Use a code (COG, COD, KOR, PRK) or the full name in the data.',
  },
  HM5043: {
    title: "rows for regions the map does not draw",
    explanation:
      "Some values in the map block's \"region\" column name real regions that the map does not draw: on us-states, Guam, the U.S. Virgin Islands, American Samoa and the Northern Mariana Islands (Puerto Rico is drawn as an inset); on us-counties, counties retired since 2010 that older data still uses, such as Connecticut's eight counties; on world-countries, Antarctica; on france-regions, the regions France had before 2016, such as Alsace; on india-states, Dadra and Nagar Haveli and Daman and Diu, merged in 2020. Their rows are left out of the map, the bar list and the totals, and the match report lists them as not drawn. Show them in a table or a bar chart beside the map, or filter them out on purpose.",
  },
  HM5044: {
    title: "symbol map of a metric that does not add up",
    explanation:
      'shape: "symbols" draws a circle on each region whose area is proportional to the value, so a reader compares circles as amounts: twice the area, twice as much. That reading holds for a sum or a count (revenue, orders, customers), which add up across regions. A ratio, average, distinct count or median does not add up, so a large circle for a small country with a high rate reads as a large amount. Colour the regions by the metric instead (remove shape), or size the symbols by a sum or count.',
  },
  HM5045: {
    title: "negative symbol sizes",
    explanation:
      "A symbol map sizes each region's circle by its value, and an area cannot be negative. Regions whose value is negative get no circle in the views where it is negative: hatchmark build checks every view the page carries (each period preset and each select or segment choice), hatchmark check the default view. The tooltip, the bar list and the screen-reader table still show the real number, and the region is not counted in the key's largest value. Size by a metric that is zero or more, such as gross revenue or orders instead of net revenue or growth, or remove shape: symbols to colour the regions by the signed value.",
  },
  HM5046: {
    title: "threshold breaks that miss a view's values",
    explanation:
      "A threshold scale colours each region by the fixed breaks the block sets, so the colours keep the same meaning in every view. When a period or a select or segment choice narrows the data, every region with a value can fall below the lowest break or at or above the highest, and the map shows a single colour there: the reader sees no difference between regions. hatchmark build checks every view the page carries (the landing view, each period preset and each select or segment choice), hatchmark check the default view. A view with one region, or whose values all sit between two breaks, does not count. Use a quantile or linear scale, which follows each period and filter, or set breaks that also cover the filtered values.",
  },
  HM5022: {
    title: "too many scatter points",
    explanation:
      'A scatter block draws at most 5,000 points: past that the dots merge into a blot and the page gets heavy. The block has more points (one per "by" value, or per "by" and "color" pair when "color" is set), so Hatchmark kept the 5,000 largest (by size, else by y) and left the rest out; the warning says how many. Set "limit" to keep fewer on purpose (no warning then), filter the dashboard, or plot a coarser column, such as country instead of city.',
  },
  HM5002: {
    title: "page over the size budget",
    explanation:
      "A built dashboard page weighs more than 3 MB of HTML, counting everything it carries: every chart drawn ahead at each layout and grain, the data of each period preset, the day-grain data a custom range is computed from, and the day-grain data per value that sets of values of a multiple select are added up from. Such a page is slow on a phone. The warning splits the size into those parts. When the custom-range data is the largest, set custom: false on the period filter so readers pick from the presets only; when the per-value data is, filter the multiple select on a column with fewer values; otherwise list fewer grains or presets, split by fewer values, or move blocks to another dashboard.",
  },
  HM5030: {
    title: "group larger than a hue family",
    explanation:
      "A group's series share one hue family and differ by lightness. The theme has only so many lightness steps that stay apart from each other, from other groups and from the context grey, so a group holds at most that many series (the message names the limit). Split the group into two, or leave the least important series ungrouped.",
  },
  HM5031: {
    title: "groups on a single-series chart",
    explanation:
      "groups colour related series of one chart alike, so they need a chart with two or more series: several metrics, or one metric with split. Remove groups, or add the related metrics.",
  },
  HM5032: {
    title: "more groups than hue families",
    explanation:
      "Each group takes its own hue family, and the theme has only so many families that can host a group while staying apart from each other and from the ungrouped series (the message names the limit). Merge groups, leave some series ungrouped, or split the chart.",
  },
  HM6001: {
    title: "missing or invalid token",
    explanation:
      "Every request to /embed/v1 on hatchmark serve needs an Authorization: Bearer header with one of the tokens in HATCHMARK_TOKENS. The request sent none, or a token the server doesn't hold. Send a token from that list; a browser should reach the dashboards through /api/v1 behind your gateway instead of holding one.",
  },
  HM6004: {
    title: "no build to answer from",
    explanation:
      "hatchmark serve answers the API from its last good build, and no build has finished successfully yet. Retry after the time in Retry-After; whoever runs the server can see why builds fail in its logs or at /status.",
  },
  HM6007: {
    title: "too many computations waiting",
    explanation:
      "hatchmark serve computes a custom range or a set of several select values on request, one at a time, with up to 8 more waiting for at most 10 seconds each. This request found the queue full or waited past the limit. Retry after the time in Retry-After; presets and single values come from the build and never wait.",
  },
  HM6008: {
    title: "state needs a live query",
    explanation:
      "The API answers from the states the build computed ahead: every period preset, custom range and select, segment and pick combination the page itself can show. This combination isn't one of them, and the server doesn't run live queries. Request a combination the page offers, or show fewer select values so the build can compute every combination.",
  },
  HM9001: {
    title: "internal error",
    explanation:
      "Hatchmark hit a bug, not a problem in your files. The details are on stderr; please open an issue at https://github.com/hatchmark-dev/hatchmark/issues with them.",
  },
} as const satisfies Record<string, { title: string; explanation: string; unsupported?: true }>;

export type DiagnosticCode = keyof typeof CODES;

export function docsCommand(code: DiagnosticCode): string {
  return `hatchmark explain ${code}`;
}

/** True for codes that describe a feature Hatchmark does not offer, not yet or by design. */
export function isUnsupportedFeature(code: DiagnosticCode): boolean {
  return "unsupported" in CODES[code];
}

export function isDiagnosticCode(value: string): value is DiagnosticCode {
  return Object.hasOwn(CODES, value);
}
