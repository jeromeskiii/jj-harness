# CLI design system

`jjh theme` and `jjh demo` render through one component library. Components never name a raw color. They only name semantic tokens, so a theme switch is a file change.

## Tokens

Every theme file must define all of these names:

`bg`, `surface`, `surface_alt`, `border`, `border_focus`, `text`, `text_muted`, `text_inverse`, `accent`, `accent_alt`, `good`, `bad`, `warn`, `info`, `pending`, `cmd`, `subcmd`, `arg_good`, `arg_bad`, `arg_placeholder`, `badge_bg`, `badge_fg`, `dot_red`, `dot_yellow`, `dot_green`.

Each token is `{ truecolor = "#RRGGBB", ansi256 = 0-255, ansi16 = 0-15 }`, plus optional `bold` / `italic` / `dim`. Load fails with a list of missing tokens if any are absent.

Bundled themes live in [`themes/nexora.toml`](../themes/nexora.toml) and [`themes/phoenix.toml`](../themes/phoenix.toml). Drop another `*.toml` with the same schema into `~/.jjh/themes/` (or the directory beside `--config`) to add a theme. Style knobs under `[style]` are optional.

## Switching

Priority:

1. `--theme`
2. `CLI_THEME`
3. `theme.toml` `active = "..."` next to the user config (`~/.jjh/theme.toml` by default)
4. `nexora`

`active = "auto"` (or `--theme auto` / `CLI_THEME=auto`) picks `nexora`, unless `CLI_THEME_ALT=1`, in which case it picks `phoenix`. Both bundled themes are dark; the alt flag is the documented auto switch.

```sh
jjh theme list
jjh theme set phoenix
jjh theme preview nexora
jjh demo --theme phoenix
```

## Rendering

Color level: `FORCE_COLOR` (`0`/`1`/`2`/`3`) beats `NO_COLOR`; otherwise a TTY uses truecolor / 256 / 16 from `COLORTERM` and `TERM`. Non-TTY output is plain. Unicode box drawing falls back to ASCII (`+`, `-`, `|`, `#`) when the locale is not UTF-8, `TERM=dumb`, or `CLI_ASCII=1`. Width is clamped to 30–100 columns and reflows to one column below 70. Inner padding is 2 spaces. Output is static: nothing animates, including when `CLI_REDUCE_MOTION` is set.

Body text pairs used by the components must stay at or above 4.5:1. `node scripts/check-theme-contrast.mjs` fails if that is violated.

## Ports

```sh
jjh theme export alacritty
jjh theme export windows-terminal
jjh theme export iterm2
jjh theme export starship
jjh theme export bat
jjh theme export delta
```

Each port is generated from the active theme tokens.

## Interactive rendering

The TUI uses the selected theme for message roles, approvals, composer and status.
Use `jjh tui --theme phoenix` to override the stored theme. The TUI follows the
terminal dimensions. Narrow welcome screens omit the mascot. NO_COLOR removes
styling while cursor positioning remains active. CLI_REDUCE_MOTION=1 freezes
spinner updates. The preview timeline uses + for good and x for bad. Its metrics
are illustrative. Contrast checks use reference palettes for indexed colors,
which can differ from a user's terminal settings.
