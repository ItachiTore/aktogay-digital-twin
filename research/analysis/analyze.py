"""Статистический анализ исследовательского прогона.

Читает research/results/experiment.csv и calibration.csv, пишет
research/results/analysis.md с таблицами 1-4 и печатает их же в консоль.

    python research/analysis/analyze.py
    python research/analysis/analyze.py --results research/results --alpha 0.05

Ничего не придумывает: все числа считаются из CSV, полученных прогоном модели.
"""

from __future__ import annotations

import argparse
import math
import sys
from pathlib import Path

import numpy as np
import pandas as pd
from scipy import stats

PRIMARY = [
    ("avg_queue_min", "Ожидание в очереди, мин/погрузку", "down"),
    ("tph", "Производительность, т/ч", "up"),
]
SECONDARY = [
    ("truck_idle_h", "Простой самосвалов, ч", "down"),
    ("excavator_idle_h", "Простой экскаваторов, ч", "down"),
    ("plan_total_pct", "Выполнение плана смены, %", "up"),
    ("crusher_idle_min", "Простой дробилки, мин", "down"),
]
CAL_TOL_PCT = 10.0


# ───────────────────────────── статистика ─────────────────────────────


def holm(pvals: list[float]) -> list[float]:
    """Поправка Холма: возвращает скорректированные p в исходном порядке."""
    m = len(pvals)
    order = sorted(range(m), key=lambda i: pvals[i])
    adj = [0.0] * m
    running = 0.0
    for rank, idx in enumerate(order):
        val = (m - rank) * pvals[idx]
        running = max(running, val)
        adj[idx] = min(1.0, running)
    return adj


def paired_test(diff: np.ndarray, alpha: float) -> tuple[str, float, float]:
    """Выбор критерия по Шапиро-Уилку. Возвращает (название, p критерия, p Шапиро)."""
    n = len(diff)
    if n < 3:
        return ("недостаточно наблюдений", float("nan"), float("nan"))
    if np.allclose(diff, diff[0]):
        return ("различий нет", 1.0, float("nan"))
    p_shapiro = float(stats.shapiro(diff).pvalue)
    if p_shapiro > alpha:
        p = float(stats.ttest_1samp(diff, 0.0).pvalue)
        return ("парный t", p, p_shapiro)
    try:
        p = float(stats.wilcoxon(diff).pvalue)
    except ValueError:
        p = 1.0
    return ("Уилкоксон", p, p_shapiro)


def ci95(diff: np.ndarray) -> tuple[float, float]:
    n = len(diff)
    if n < 2:
        return (float("nan"), float("nan"))
    sd = float(np.std(diff, ddof=1))
    if sd == 0:
        m = float(np.mean(diff))
        return (m, m)
    half = float(stats.t.ppf(0.975, n - 1)) * sd / math.sqrt(n)
    m = float(np.mean(diff))
    return (m - half, m + half)


def cohen_dz(diff: np.ndarray) -> float:
    sd = float(np.std(diff, ddof=1)) if len(diff) > 1 else 0.0
    return float("nan") if sd == 0 else float(np.mean(diff)) / sd


def paired_frame(df: pd.DataFrame, metric: str) -> pd.DataFrame:
    """Сводит прогоны в пары fixed/smart по seed. Непарные seed отбрасываются."""
    wide = df.pivot_table(index="seed", columns="policy", values=metric, aggfunc="first")
    if "fixed" not in wide or "smart" not in wide:
        return pd.DataFrame(columns=["fixed", "smart"])
    return wide.dropna(subset=["fixed", "smart"])


def fmt(v: float, digits: int = 2) -> str:
    if v is None or (isinstance(v, float) and not math.isfinite(v)):
        return "—"
    return f"{v:,.{digits}f}".replace(",", " ")


def fmt_p(p: float) -> str:
    if not math.isfinite(p):
        return "—"
    return "< 0,001" if p < 0.001 else f"{p:.3f}".replace(".", ",")


def ru(s: str) -> str:
    return s.replace(".", ",")


# ───────────────────────────── таблицы ─────────────────────────────


def table1(cal: pd.DataFrame) -> list[str]:
    out = [
        "### Таблица 1. Сверка модели с опубликованными показателями",
        "",
        "| Показатель | Опубликовано | Модель | Отклонение, % | В пределах ±10 %? |",
        "|---|---:|---:|---:|:---:|",
    ]
    for _, r in cal.iterrows():
        dev = float(r["deviation_pct"])
        ok = "да" if abs(dev) <= CAL_TOL_PCT else "**нет**"
        out.append(
            f"| {r['indicator']} ({r['unit']}) | {ru(fmt(float(r['published'])))} "
            f"| {ru(fmt(float(r['model'])))} | {ru(fmt(dev, 1))} | {ok} |"
        )
    worst = cal["deviation_pct"].abs().max() if len(cal) else float("nan")
    out += ["", f"Наибольшее отклонение по модулю: {ru(fmt(worst, 1))} %.", ""]
    return out


def effect_table(df: pd.DataFrame, metrics, title: str, note: str, alpha: float, use_holm: bool) -> list[str]:
    out = [f"### {title}", ""]
    if note:
        out += [note, ""]
    for metric, label, direction in metrics:
        rowsdata = []
        for fleet in sorted(df["fleet_size"].unique()):
            sub = df[df["fleet_size"] == fleet]
            pairs = paired_frame(sub, metric)
            if pairs.empty:
                continue
            f = pairs["fixed"].to_numpy(dtype=float)
            s = pairs["smart"].to_numpy(dtype=float)
            d = s - f
            test, p, _ = paired_test(d, alpha)
            lo, hi = ci95(d)
            base = float(np.mean(f))
            pct = float("nan") if base == 0 else float(np.mean(d)) / base * 100.0
            rowsdata.append(
                dict(
                    fleet=int(fleet),
                    n=len(d),
                    f_m=float(np.mean(f)),
                    f_sd=float(np.std(f, ddof=1)) if len(f) > 1 else float("nan"),
                    s_m=float(np.mean(s)),
                    s_sd=float(np.std(s, ddof=1)) if len(s) > 1 else float("nan"),
                    diff=float(np.mean(d)),
                    lo=lo,
                    hi=hi,
                    pct=pct,
                    test=test,
                    dz=cohen_dz(d),
                    p=p,
                )
            )
        if not rowsdata:
            continue
        ps = [r["p"] for r in rowsdata]
        adj = holm(ps) if use_holm else ps
        better = "меньше — лучше" if direction == "down" else "больше — лучше"
        out += [
            f"**{label}** ({better}, n = {rowsdata[0]['n']} пар на размер парка)",
            "",
            "| Размер парка | Фикс. M (SD) | Умная M (SD) | Разница [95 % ДИ] | Изменение, % | Критерий | Коэн d | p"
            + (" (Холм)" if use_holm else "")
            + " |",
            "|---:|---:|---:|---:|---:|---|---:|---:|",
        ]
        for r, pa in zip(rowsdata, adj):
            out.append(
                f"| {r['fleet']} | {ru(fmt(r['f_m']))} ({ru(fmt(r['f_sd']))}) "
                f"| {ru(fmt(r['s_m']))} ({ru(fmt(r['s_sd']))}) "
                f"| {ru(fmt(r['diff']))} [{ru(fmt(r['lo']))}; {ru(fmt(r['hi']))}] "
                f"| {ru(fmt(r['pct'], 1))} | {r['test']} | {ru(fmt(r['dz']))} | {fmt_p(pa)} |"
            )
        out.append("")
    return out


def secondary_table(df: pd.DataFrame, alpha: float) -> list[str]:
    return effect_table(
        df,
        SECONDARY,
        "Вторичные показатели (разведочный анализ)",
        "Поправка на множественность не применялась: это разведочный анализ, выводы предварительные.",
        alpha,
        use_holm=False,
    )


def ablation_block(df: pd.DataFrame, alpha: float) -> tuple[list[str], dict]:
    out = ["### Абляция: умная стратегия с прогнозом отказов", ""]
    summary: dict = {}
    if df.empty:
        return out + ["Прогонов этого типа в данных нет.", ""], summary
    out += [
        "| Показатель | Фикс. M (SD) | Умная + прогноз M (SD) | Разница [95 % ДИ] | Изменение, % | Критерий | Коэн d | p |",
        "|---|---:|---:|---:|---:|---|---:|---:|",
    ]
    for metric, label, _ in PRIMARY + SECONDARY:
        pairs = paired_frame(df, metric)
        if pairs.empty:
            continue
        f = pairs["fixed"].to_numpy(dtype=float)
        s = pairs["smart"].to_numpy(dtype=float)
        d = s - f
        test, p, _ = paired_test(d, alpha)
        lo, hi = ci95(d)
        base = float(np.mean(f))
        pct = float("nan") if base == 0 else float(np.mean(d)) / base * 100.0
        summary[metric] = dict(diff=float(np.mean(d)), pct=pct, p=p)
        out.append(
            f"| {label} | {ru(fmt(float(np.mean(f))))} ({ru(fmt(float(np.std(f, ddof=1))))}) "
            f"| {ru(fmt(float(np.mean(s))))} ({ru(fmt(float(np.std(s, ddof=1))))}) "
            f"| {ru(fmt(float(np.mean(d))))} [{ru(fmt(lo))}; {ru(fmt(hi))}] "
            f"| {ru(fmt(pct, 1))} | {test} | {ru(fmt(cohen_dz(d)))} | {fmt_p(p)} |"
        )
    out.append("")
    return out, summary


def sensitivity_block(df: pd.DataFrame, base: pd.DataFrame, alpha: float) -> tuple[list[str], dict]:
    out = ["### Чувствительность: по одному параметру за раз", ""]
    summary: dict = {}
    if df.empty:
        return out + ["Прогонов этого типа в данных нет.", ""], summary
    out += [
        "Для каждого сочетания параметра и уровня — тот же парный разрыв «умная минус фиксированная»."
        " Вопрос не в том, меняется ли абсолютный результат (он меняется заведомо), а в том,"
        " сохраняется ли преимущество умной стратегии.",
        "",
        "| Параметр | Уровень | Показатель | Разница [95 % ДИ] | Изменение, % | Знак сохранился? | p |",
        "|---|---|---|---:|---:|:---:|---:|",
    ]
    base_sign = {}
    for metric, _, _ in PRIMARY:
        pairs = paired_frame(base, metric)
        if not pairs.empty:
            base_sign[metric] = np.sign(float(np.mean(pairs["smart"] - pairs["fixed"])))
    kept = 0
    total = 0
    for param in sorted(df["sensitivity_param"].dropna().unique()):
        for level in sorted(df[df["sensitivity_param"] == param]["sensitivity_level"].unique()):
            sub = df[(df["sensitivity_param"] == param) & (df["sensitivity_level"] == level)]
            for metric, label, _ in PRIMARY:
                pairs = paired_frame(sub, metric)
                if pairs.empty:
                    continue
                d = (pairs["smart"] - pairs["fixed"]).to_numpy(dtype=float)
                test, p, _ = paired_test(d, alpha)
                lo, hi = ci95(d)
                basem = float(np.mean(pairs["fixed"]))
                pct = float("nan") if basem == 0 else float(np.mean(d)) / basem * 100.0
                same = np.sign(float(np.mean(d))) == base_sign.get(metric, np.sign(float(np.mean(d))))
                total += 1
                kept += 1 if same else 0
                out.append(
                    f"| {param} | {level} | {label} | {ru(fmt(float(np.mean(d))))} [{ru(fmt(lo))}; {ru(fmt(hi))}] "
                    f"| {ru(fmt(pct, 1))} | {'да' if same else '**нет**'} | {fmt_p(p)} |"
                )
    summary["kept"] = kept
    summary["total"] = total
    out.append("")
    return out, summary


def table4(df: pd.DataFrame, cal: pd.DataFrame, abl: dict, sens: dict, alpha: float) -> list[str]:
    """Сводка по критериям исследования."""
    rows = []

    within = int((cal["deviation_pct"].abs() <= CAL_TOL_PCT).sum()) if len(cal) else 0
    rows.append(
        (
            "Валидность модели",
            "Отклонение от опубликованных значений",
            "Все показатели в пределах ±10 %",
            f"{within} из {len(cal)} в пределах; максимум {ru(fmt(cal['deviation_pct'].abs().max(), 1))} %"
            if len(cal)
            else "нет данных",
        )
    )

    for metric, label, direction in PRIMARY:
        ps, pcts = [], []
        for fleet in sorted(df["fleet_size"].unique()):
            pairs = paired_frame(df[df["fleet_size"] == fleet], metric)
            if pairs.empty:
                continue
            d = (pairs["smart"] - pairs["fixed"]).to_numpy(dtype=float)
            ps.append(paired_test(d, alpha)[1])
            basem = float(np.mean(pairs["fixed"]))
            pcts.append(float("nan") if basem == 0 else float(np.mean(d)) / basem * 100.0)
        if not ps:
            continue
        adj = holm(ps)
        sig = sum(1 for p in adj if p < alpha)
        want = "снижение" if direction == "down" else "рост"
        got = [p for p in pcts if math.isfinite(p)]
        rng = f"от {ru(fmt(min(got), 1))} % до {ru(fmt(max(got), 1))} %" if got else "—"
        rows.append(
            (
                f"Эффект: {label.split(',')[0].lower()}",
                f"Парная разница «умная − фиксированная», {want}",
                f"Значимо при α = {ru(str(alpha))} после поправки Холма",
                f"значимо в {sig} из {len(adj)} размеров парка; изменение {rng}",
            )
        )

    sec_dir = []
    for metric, label, direction in SECONDARY:
        pairs = paired_frame(df, metric)
        if pairs.empty:
            continue
        d = float(np.mean(pairs["smart"] - pairs["fixed"]))
        good = (d < 0) if direction == "down" else (d > 0)
        sec_dir.append(f"{label.split(',')[0].lower()}: {'в пользу умной' if good else 'не в пользу умной'}")
    rows.append(
        (
            "Вторичные показатели",
            "Направление парной разницы",
            "Разведочный анализ, без поправки",
            "; ".join(sec_dir) if sec_dir else "нет данных",
        )
    )

    rows.append(
        (
            "Устойчивость",
            "Сохранение знака эффекта при ±20 % по параметрам",
            "Знак сохраняется во всех прогонах",
            f"знак сохранён в {sens.get('kept', 0)} из {sens.get('total', 0)} сочетаний"
            if sens.get("total")
            else "нет данных",
        )
    )

    if abl:
        q = abl.get("avg_queue_min", {})
        t = abl.get("tph", {})
        rows.append(
            (
                "Абляция: прогноз отказов",
                "Умная + прогноз против фиксированной",
                "Направление то же, что без прогноза",
                f"очередь {ru(fmt(q.get('pct', float('nan')), 1))} %, производительность {ru(fmt(t.get('pct', float('nan')), 1))} %",
            )
        )
    else:
        rows.append(("Абляция: прогноз отказов", "Умная + прогноз против фиксированной", "—", "нет данных"))

    out = [
        "### Таблица 4. Сводка по критериям",
        "",
        "| Критерий | Мера | Целевое значение | Результат |",
        "|---|---|---|---|",
    ]
    out += [f"| {a} | {b} | {c} | {d} |" for a, b, c, d in rows]
    out.append("")
    return out


# ───────────────────────────── точка входа ─────────────────────────────


def main() -> None:
    # Консоль Windows по умолчанию не в UTF-8, а отчёт на русском.
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except (AttributeError, OSError):
        pass
    ap = argparse.ArgumentParser(description="Анализ исследовательского прогона")
    here = Path(__file__).resolve().parents[1] / "results"
    ap.add_argument("--results", default=str(here), help="папка с experiment.csv и calibration.csv")
    ap.add_argument("--alpha", type=float, default=0.05)
    ap.add_argument("--out", default=None, help="куда писать отчёт (по умолчанию <results>/analysis.md)")
    args = ap.parse_args()

    rdir = Path(args.results)
    exp_path = rdir / "experiment.csv"
    cal_path = rdir / "calibration.csv"
    if not exp_path.exists():
        raise SystemExit(f"нет файла {exp_path}: сначала выполните `npm run experiment` в app/")

    df = pd.read_csv(exp_path)
    cal = pd.read_csv(cal_path) if cal_path.exists() else pd.DataFrame()

    main_df = df[df["run_type"] == "main"]
    abl_df = df[df["run_type"] == "ablation"]
    sens_df = df[df["run_type"] == "sensitivity"]
    base_fleet = int(abl_df["fleet_size"].iloc[0]) if len(abl_df) else 20
    base_df = main_df[main_df["fleet_size"] == base_fleet]

    commit = str(df["git_commit"].iloc[0]) if len(df) else "unknown"
    stamp = str(df["timestamp"].iloc[0]) if len(df) else "—"
    seeds = sorted(main_df["seed"].unique()) if len(main_df) else []

    lines = [
        "# Результаты исследовательского прогона",
        "",
        f"Коммит модели: `{commit}`. Прогон: {stamp}. "
        f"Повторностей: {len(seeds)} (seed {min(seeds) if seeds else '—'}…{max(seeds) if seeds else '—'}), "
        f"общие случайные числа в каждой паре. Уровень значимости α = {ru(str(args.alpha))}.",
        "",
        "Результаты описывают смоделированный сценарий, построенный по открытым данным,"
        " а не работу настоящего рудника Актогай и не показатели KAZ Minerals.",
        "",
    ]
    if len(cal):
        lines += table1(cal)
    lines += effect_table(
        main_df,
        PRIMARY,
        "Таблицы 2-3. Основные показатели: умная диспетчеризация против фиксированного закрепления",
        "Прогноз отказов выключен у обеих стратегий. Поправка Холма — по четырём размерам парка внутри каждого показателя.",
        args.alpha,
        use_holm=True,
    )
    lines += secondary_table(main_df, args.alpha)
    abl_lines, abl_sum = ablation_block(abl_df, args.alpha)
    lines += abl_lines
    sens_lines, sens_sum = sensitivity_block(sens_df, base_df, args.alpha)
    lines += sens_lines
    lines += table4(main_df, cal, abl_sum, sens_sum, args.alpha)

    text = "\n".join(lines)
    out_path = Path(args.out) if args.out else rdir / "analysis.md"
    out_path.write_text(text, encoding="utf-8")
    print(text)
    print(f"\n[отчёт записан в {out_path}]")


if __name__ == "__main__":
    main()
