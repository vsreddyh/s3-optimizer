# s3-optimizer (Python twin)

Give it bucket + creds. It makes storage cheap.

Same engine as the JavaScript package, hand-ported: same modules, same
behaviors, same error strings — both suites share literal test vectors so
the twins cannot drift. Stdlib only; tests run offline (`python -m unittest`).

Wire-format note: file/config dicts use the **same camelCase keys** as the
JS package (`currentTier`, `maxAgeDays`, `tieringFunction`, …) so vectors
are shared literally. Function and module names are Pythonic (`pick_tier`).

Inputs:
1. Env vars — buckets, keys, regions. No defaults.
2. Tiers — default 2 tiers, preset 3 tiers, more = custom. 0 is fastest, bigger is slower.
3. Variables per file — default: age, last read, last edited. Custom: views, likes.
4. Functions — default: age check, last read check, last edited check. Custom: user function.

Only our brain. No Amazon Intelligent Tiering. No Azure Smart Tiering.
