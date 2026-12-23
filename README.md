# Content Index Sync

[简体中文](README.zh-CN.md) · Obsidian desktop 1.13+ · MIT

Maintain a readable Markdown index for a folder of notes. Choose where pages live, preview the changes, then edit and review your summaries inside Obsidian. The index stays readable when the plugin is disabled.

## First index

1. Right-click a folder and select **Preview folder index**.
2. Choose the layout and filename. Start with one folder. You can add more non-overlapping folders later.
3. Check the before and after text, then select **Confirm and apply**. The plugin writes only the selected index pages. Source notes stay untouched.
4. Open **Review summaries**. Read the preview, enter a one-line summary and select **Save & next**.

| Layout | How it organizes notes |
| --- | --- |
| Single page | Includes descendants on one page. |
| Per folder | Gives each folder with content its own page and links to child pages. |
| Adaptive | Splits off larger branches when a page exceeds its capacity. A leaf with no subfolders keeps every entry. |

Pin a subfolder to keep its own page. Enable automatic creation and merging if structural changes should be applied without another preview. Merging moves the managed entries and leaves the old file with its personal text and empty boundaries.

## Editing and review

- Each note has one detailed entry. Change the summary after the link in the form ` — One-line summary`, before the hidden row marker. Keep the link, numbering and marker intact.
- Put freeform Markdown outside the `folder-index:begin` and `folder-index:end` comments. Inside those boundaries, headings and navigation are generated.
- When the body changes, review the previous summary. Use **Approve** if it is still accurate, **Later** to defer it in this session, or **Skip summary** if the note needs none.
- Use **Locate current note** to jump to its entry. Check whether a missing note moved before confirming removal of its record.
- Choose daily or weekly reminders in settings. Reminders are off by default.

## Data and recovery

The plugin runs locally, without a network service or another plugin. Back up your Markdown files and both rotating snapshots in the plugin folder under `.state/`. Snapshots can include summaries, paths and pending writes. Keep them private.

If the plugin reports a name collision or a damaged index, review the file and restore its missing boundaries or entries before trying again. A same-named personal note is never automatically claimed. Interrupted writes are checked at startup. A conflicting edit needs manual review.

## Install

Download `main.js`, `styles.css` and `manifest.json` from the [latest release](../../releases/latest). Put all three in `<vault>/.obsidian/plugins/content-index-sync/`, restart Obsidian and enable **Content Index Sync** in Community plugins. If you use a custom configuration folder, substitute it for `.obsidian`.

## Development

Use Node.js 22 and npm. Run `npm ci` and `npm run verify` to check types, run tests and build the three files in `release/`. Test changes in a disposable vault. For bug reports, use fictional sample notes and omit personal paths, screenshots of private data and local state files.

## License

[MIT](LICENSE)
