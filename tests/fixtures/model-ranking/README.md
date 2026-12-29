# Ranking copies for the model-ranking tests

Copies read on 2026-12-28, cut to the columns the reader uses.

| File                                                        | Source                                                                              | Licence, credit                                                                                           |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| epoch.csv                                                   | https://epoch.ai/data/eci_scores.csv                                                | Epoch AI, Epoch Capabilities Index, CC BY                                                                 |
| lmarena.json                                                | Hugging Face data set lmarena-ai/leaderboard-dataset, overall, published 2026-12-24 | LMArena; `[name, rating]`, one row per model, a part of the list                                          |
| livebench-2.csv, livebench-1.csv, livebench-categories.json | https://livebench.ai, releases 2026-12-16 and 2026-06-25                            | LiveBench, CC BY 4.0                                                                                      |
| terminal-bench.json                                         | https://www.tbench.ai, Terminal-Bench 4.1                                           | Terminal-Bench; `[model, effort, percent solved, date]`                                                   |
| forecastbench.csv                                           | https://github.com/forecastingresearch/forecastbench-datasets, tournament board     | Forecasting Research Institute, CC BY-SA 4.0; prompt variants and outside teams left out but for six rows |

`expected-public.json` is the result of the separate Python calculation on the same copies:
`{ model key: [public score, rankings that list it] }`.

Both sides keep words that belong to a model's own name (`whole` in
`scripts/lib/model-ranking-names.json`), such as the "Max" of Qwen4 Max.
