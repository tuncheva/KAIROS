# Експеримент: мултиагентна система срещу единичен агент

Сравнява MAS (A1 + специалисти) с един агент с всички инструменти върху 60
двуезични случая (`tests/agents/experiment/cases.ts`) в демо фикстура
(`tests/agents/experiment/fixture/`). Нищо не се записва в данните: инструментите
за промяна само записват чернова.

## Стъпки

1. **Пробен прогон (без мрежа и без ключ).** Скриптиран модел, 12 случая:

   ```bash
   EXP_DATABASE_URL=<postgres…/kairos_test> pnpm eval:experiment -- run --dry --pilot
   ```

   Работи се във временна схема, както интеграционните тестове. Базата трябва да
   е тази на интеграционните тестове (`kairos_test`, без `vector` в `public`, за
   да го създаде миграцията в схемата); без `EXP_DATABASE_URL` се ползва
   `DATABASE_URL` от `.env`.

   Пише `dry-<дата>-pilot/` (игнорирана от git) и `src/data/evaluation/summary.json`
   с празни измервания (`dryRun: true`, `verdict: "pending"`).
2. **Сонда** за всеки модел (ключът е в `.env`; `--rpd` е дневният лимит от AI Studio):

   ```bash
   pnpm eval:experiment -- probe --model <модел> --rpd <n>
   ```

3. **Пилот** (12 × 2 езика × 2 системи × 1 повторение):

   ```bash
   pnpm eval:experiment -- run --pilot --model <модел> --reps 1 --rpd <n> --run-id <дата>-pilot
   ```

4. **Преглед на пилота** и попълване на `preregistration.md` (X, модели, K).
   Файлът се комитва **преди** основния прогон; без X основният прогон отказва.
5. **Основен прогон** (K нечетно; при изчерпана квота изход 75 и `--resume`):

   ```bash
   pnpm eval:experiment -- run --model <a> --model <b> --reps 3 --rpd <n> --run-id <дата>-main
   pnpm eval:experiment -- run --resume <дата>-main
   ```

6. **Отчет** от наличния `raw.jsonl` (0 заявки), `--app` обновява копието за приложението:

   ```bash
   pnpm eval:experiment:report -- <дата>-main --app
   ```

## Папка на прогона `<runId>/`

`manifest.json` (commit, хешове на случаите и фикстурата, модели, лимити),
`raw.jsonl` (ред на завършена заявка, само добавяне), `quota.json`,
`summary.json`, `report.md`, `fig-*.png`.
