# @sprigr/apps-figure-format

One figure as text. No runtime dependencies.

```bash
npm install @sprigr/apps-figure-format
```

```ts
import { formatFigure } from '@sprigr/apps-figure-format';

formatFigure(1234.5, { format: 'currency' });             // "1,234.50"
formatFigure(0.125, { format: 'percent_fraction' });      // "12.5%"
formatFigure(12.5, { format: 'percent' });                // "12.5%"
formatFigure(7500, { format: 'duration' });               // "2h 5m"
formatFigure(1234.5, { format: 'number', thousands: false }); // "1234.5"
```

`formatFigure(value, { format?, decimals?, thousands? })`. `value` is a
number, string, boolean or null. `FIGURE_FORMATS` lists every name.

## Two families, one meaning per name

The analytics grid and the figures ledger printed numbers differently, and
both outputs are already in front of users, so each keeps its own names.

App formats (the sprigr-analytics grid): Intl en-AU, rounded by the engine.

| name | default decimals | notes |
|---|---|---|
| `number` | 0 to 2 | also the fallback for a missing or unknown format |
| `integer` | 0 | |
| `currency` | 2 | no symbol |
| `percent_fraction` | 0 to 1 | the value is a fraction: 0.125 is "12.5%" |

`decimals` sets min and max to that number. Grouping is on unless
`thousands === false`. Intl prints a rounded negative zero as "-0".

Ledger formats (sprigr-team's figures ledger): its own half-up rounding.

| name | prints |
|---|---|
| `number_ledger` | grouped, up to 2 decimals, trailing zeros stripped; "-" only when the rounded value is not zero |
| `aud` | "$1,234.50", sign before the "$" |
| `percent` | the value AS a percentage: 12.5 is "12.5%", 1 decimal default |
| `date` | "13 Dec 2026" from YYYY-MM-DD or epoch ms (UTC) |
| `duration` | seconds as the two largest units: "2h 5m" |
| `text` | the value as written |

Ledger formats always group thousands; `thousands` has no effect on them.

Under every format, null prints "", a boolean "yes" or "no", and a string
prints unchanged (except `date`, which reads YYYY-MM-DD).

`number` and `number_ledger` disagree on some inputs (10000.005, -0.001,
1e21 and above, values past 2^53, Infinity). The tests pin both sides.
