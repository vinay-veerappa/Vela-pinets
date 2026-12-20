import type {
    OHLCV,
    IndicatorModel,
    SeriesPoint,
    CandleBarColor,
    FillGradientStop,
    Background,
    PriceLine,
    DrawingLine,
    DrawingBox,
    DrawingLabel,
    DrawingPolyline,
    DrawingLinefill,
    DrawingTable,
    TradeExecution,
} from '@luxalgo/vela/plugin';
import type { PinePlot, PinePlotPoint, PineTrade } from './PineRun';
import { asString, asNumber } from './PineRun';
import { classifyStyle } from './styleMap';
import { normColor, isVisibleColor, INVISIBLE_COLOR } from './colors';
import { IdentityMap } from './identityMap';
import { toLines, toBoxes, toLabels, toPolylines, toLinefills, toTables } from './drawings';
import { hasVisibleTrackPrice } from './toScene';

export interface SeriesPointsTailDelta {
    seriesIdx: number;
    kind: 'points';
    /** Replace `series.points` from `fromIndex` onward with `points`. */
    fromIndex: number;
    points: SeriesPoint[];
}

export interface SeriesBarsTailDelta {
    seriesIdx: number;
    kind: 'bars';
    fromIndex: number;
    bars: OHLCV[];
    barColorsFromIndex?: number;
    barColors?: Array<CandleBarColor | null>;
}

export interface FillTailDelta {
    fillIdx: number;
    colorsFromIndex?: number;
    colors?: Array<string | null>;
    gradientFromIndex?: number;
    gradient?: Array<FillGradientStop | null>;
}

export interface BarColorsTailDelta {
    fromTime: number;
    entries: Array<{ time: number; color: string }>;
}

export interface ModelDelta {
    series?: Array<SeriesPointsTailDelta | SeriesBarsTailDelta>;
    fills?: FillTailDelta[];
    barColors?: BarColorsTailDelta;
    backgrounds?: Background[];
    priceLines?: PriceLine[];
    lines?: DrawingLine[];
    boxes?: DrawingBox[];
    labels?: DrawingLabel[];
    polylines?: DrawingPolyline[];
    linefills?: DrawingLinefill[];
    tables?: DrawingTable[];
    trades?: TradeExecution[];
}

export type LivePatchOutcome =
    | { kind: 'full'; model: IndicatorModel }
    | { kind: 'delta'; delta: ModelDelta }
    | { kind: 'noop' };

/** Loose view of raw PineTS Context (matches normalizeContext.ts). */
interface RawContext {
    fullContext?: RawContext;
    plots?: Record<string, RawPlot | undefined>;
    indicator?: Record<string, unknown>;
    strategy?: {
        config?: Record<string, unknown>;
        opentrades?: unknown[];
        closedtrades?: unknown[];
    };
}

interface RawPlot {
    title?: unknown;
    options?: Record<string, unknown>;
    data?: PinePlotPoint[];
    plot1?: unknown;
    plot2?: unknown;
}

interface PointSeriesTrack {
    kind: 'points';
    key: string;
    seriesIdx: number;
    prevLen: number;
    /** Timestamp at index `Math.max(0, prevLen - 2) - 1` (or NaN if none) to verify prefix immutability in O(1). */
    prefixCheckIdx: number;
    prefixCheckTime: number;
    hasPerBarColor: boolean;
    offset: number;
    requiresFullOnLenChange: boolean;
    hasTrackPrice: boolean;
    trackPriceId?: string;
    trackPriceTitle?: string;
    trackPriceWidth?: number;
    repColor?: string;
    prevTail: SeriesPoint[];
    prevTailStart: number;
}

interface BarSeriesTrack {
    kind: 'bars';
    key: string;
    seriesIdx: number;
    prevLen: number;
    prefixCheckIdx: number;
    prefixCheckTime: number;
    hasBarColors: boolean;
    requiresFullOnLenChange: boolean;
    prevTailBars: OHLCV[];
    prevTailColors?: Array<CandleBarColor | null>;
    prevTailStart: number;
}

interface FillTrack {
    key: string;
    fillIdx: number;
    prevLen: number;
    prefixCheckIdx: number;
    prefixCheckTime: number;
    mode: 'flat' | 'colors' | 'gradient';
    flatColor?: string;
    prevTailColors?: Array<string | null>;
    prevTailGradient?: Array<FillGradientStop | null>;
    prevTailStart: number;
}

interface BarColorTrack {
    key: string;
    prevLen: number;
    prefixCheckIdx: number;
    prefixCheckTime: number;
    requiresFullOnLenChange: boolean;
    prevTailSig: string;
}

interface TailGuardTrack {
    key: string;
    cls: 'background' | 'markers';
    prevLen: number;
    prefixCheckIdx: number;
    prefixCheckTime: number;
    requiresFullOnLenChange: boolean;
    prevTailSig: string;
}

interface DrawingPlotTrack {
    key: string;
    cls: 'drawing_line' | 'drawing_box' | 'label' | 'drawing_polyline' | 'linefill' | 'table';
    title: string;
}

interface LiveBaseline {
    instanceId: string;
    plotKeys: string[];
    metaKey: string;
    seriesTracks: Array<PointSeriesTrack | BarSeriesTrack>;
    fillTracks: FillTrack[];
    barColorTracks: BarColorTrack[];
    tailGuardTracks: TailGuardTrack[];
    drawingPlots: DrawingPlotTrack[];
    hasMarkerLabels: boolean;
    hasHlines: boolean;
    hasTrackPrices: boolean;
    /** Cached JSON fingerprints of dynamic collections so unchanged collections are omitted from deltas. */
    sigPriceLines: string;
    sigLines: string;
    sigBoxes: string;
    sigLabels: string;
    sigDrawingLabels: string;
    sigPolylines: string;
    sigLinefills: string;
    sigTables: string;
    sigTrades: string;
    lastPriceLines: PriceLine[];
}

function displayIncludesPane(v: unknown): boolean {
    if (typeof v !== 'string') return true;
    return v.includes('all') || v.includes('pane');
}

function seriesPointEqual(a: SeriesPoint | undefined, b: SeriesPoint | undefined): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.time === b.time && a.value === b.value && a.color === b.color;
}

function ohlcvEqual(a: OHLCV | undefined, b: OHLCV | undefined): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.time === b.time && a.open === b.open && a.high === b.high && a.low === b.low && a.close === b.close;
}

function candleColorEqual(a: CandleBarColor | null | undefined, b: CandleBarColor | null | undefined): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.color === b.color && a.wickColor === b.wickColor && a.borderColor === b.borderColor;
}

function gradientEqual(a: FillGradientStop | null | undefined, b: FillGradientStop | null | undefined): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return a.topValue === b.topValue && a.bottomValue === b.bottomValue && a.topColor === b.topColor && a.bottomColor === b.bottomColor;
}

function convertPoint(d: PinePlotPoint, hasPerBarColor: boolean): SeriesPoint {
    const value = typeof d.value === 'number' && Number.isFinite(d.value) ? d.value : null;
    const color = normColor(d.options?.color);
    if (color) return { time: d.time, value, color };
    return hasPerBarColor ? { time: d.time, value, color: INVISIBLE_COLOR } : { time: d.time, value };
}

function convertGradient(d: PinePlotPoint): FillGradientStop | null {
    const o = d.options ?? {};
    const tv = asNumber(o.top_value);
    const bv = asNumber(o.bottom_value);
    const tc = typeof o.top_color === 'string' ? o.top_color : undefined;
    const bc = typeof o.bottom_color === 'string' ? o.bottom_color : undefined;
    if (tv === undefined || bv === undefined || (!tc && !bc)) return null;
    return { topValue: tv, bottomValue: bv, topColor: tc ?? 'rgba(0,0,0,0)', bottomColor: bc ?? 'rgba(0,0,0,0)' };
}

function convertCandleColor(d: PinePlotPoint): CandleBarColor | null {
    const o = d.options ?? {};
    const color = normColor(o.color);
    const wickColor = normColor(o.wickcolor);
    const borderColor = normColor(o.bordercolor);
    if (!color && !wickColor && !borderColor) return null;
    return { color, wickColor, borderColor };
}

function fastSig(arr: readonly unknown[] | undefined): string {
    if (!arr || arr.length === 0) return '[]';
    return JSON.stringify(arr);
}

function tailWindowSig(data: PinePlotPoint[], start: number, cls: 'barcolor' | 'background' | 'markers', end = data.length): string {
    let sig = '';
    const limit = Math.min(end, data.length);
    for (let i = start; i < limit; i += 1) {
        const d = data[i]!;
        if (cls === 'barcolor') {
            sig += `${d.time}:${normColor(d.options?.color) ?? ''};`;
        } else if (cls === 'background') {
            const active = d.value === true ? (normColor(d.options?.color) ?? '') : '';
            sig += `${d.time}:${active};`;
        } else {
            const v = d.value;
            const active = v === true || (typeof v === 'number' && Number.isFinite(v) && v !== 0);
            if (!active) {
                sig += `${d.time}:0;`;
            } else {
                const o = d.options;
                sig += `${d.time}:${String(v)}:${String(o?.color ?? '')}:${String(o?.text ?? '')}:${String(o?.textcolor ?? '')}:${String(o?.location ?? '')}:${String(o?.shape ?? '')}:${String(o?.size ?? '')}:${String(o?.char ?? '')};`;
            }
        }
    }
    return sig;
}

function isTailMonotonic(data: PinePlotPoint[], start: number): boolean {
    let prev = start > 0 ? data[start - 1]!.time : -Infinity;
    for (let i = start; i < data.length; i += 1) {
        const t = data[i]!.time;
        if (typeof t !== 'number' || t <= prev) return false;
        prev = t;
    }
    return true;
}

function metaKeyOf(root: RawContext): string {
    const ind = root.indicator ?? {};
    const cfg = root.strategy?.config ?? {};
    const title = String(cfg.title ?? ind.title ?? '');
    const shorttitle = String(cfg.shorttitle ?? ind.shorttitle ?? '');
    const overlay = String(cfg.overlay ?? ind.overlay ?? '');
    return `${title}|${shorttitle}|${overlay}`;
}

function rawToPinePlot(key: string, raw: RawPlot | undefined): PinePlot {
    const p = raw ?? {};
    const options = p.options ?? {};
    return {
        key,
        title: asString(p.title),
        style: asString(options.style),
        options,
        data: Array.isArray(p.data) ? p.data : [],
        plot1: asString(p.plot1) ?? asString(options.plot1),
        plot2: asString(p.plot2) ?? asString(options.plot2),
    };
}

function extractTrades(root: RawContext): TradeExecution[] {
    const strat = root.strategy;
    if (!strat) return [];
    const closed = Array.isArray(strat.closedtrades) ? strat.closedtrades : [];
    const open = Array.isArray(strat.opentrades) ? strat.opentrades : [];
    if (closed.length === 0 && open.length === 0) return [];
    const pineTrades: PineTrade[] = [];
    for (const raw of [...closed, ...open]) {
        const t = (raw ?? {}) as Record<string, unknown>;
        const entry_price = asNumber(t.entry_price);
        const entry_time = asNumber(t.entry_time);
        const size = asNumber(t.size);
        if (entry_price === undefined || entry_time === undefined || size === undefined || size === 0) continue;
        pineTrades.push({
            id: asString(t.id) ?? `trade_${pineTrades.length}`,
            entry_id: asString(t.entry_id) ?? '',
            entry_price,
            entry_time,
            entry_comment: asString(t.entry_comment),
            exit_id: asString(t.exit_id),
            exit_price: asNumber(t.exit_price),
            exit_time: asNumber(t.exit_time),
            exit_comment: asString(t.exit_comment),
            size,
            status: t.status === 'closed' ? 'closed' : 'open',
        });
    }
    const groups = new Map<string, TradeExecution>();
    const fill = (e: TradeExecution): void => {
        const key = `${e.time}|${e.side}|${e.label ?? ''}`;
        const g = groups.get(key);
        if (!g) {
            groups.set(key, e);
            return;
        }
        g.qty = (g.qty ?? 0) + (e.qty ?? 0);
        if (e.kind === 'entry' && g.kind === 'exit') {
            g.kind = 'entry';
            g.price = e.price;
            g.tradeId = e.tradeId;
        }
    };
    for (const t of pineTrades) {
        const long = t.size > 0;
        const qty = Math.abs(t.size);
        fill({
            time: t.entry_time,
            price: t.entry_price,
            side: long ? 'buy' : 'sell',
            kind: 'entry',
            label: t.entry_comment ?? t.entry_id,
            qty,
            tradeId: t.id,
        });
        if (t.status === 'closed' && t.exit_time != null && t.exit_price != null) {
            fill({
                time: t.exit_time,
                price: t.exit_price,
                side: long ? 'sell' : 'buy',
                kind: 'exit',
                label: t.exit_comment ?? t.exit_id,
                qty,
                tradeId: t.id,
            });
        }
    }
    return [...groups.values()].sort((a, b) => a.time - b.time);
}

/**
 * Stateful incremental live patcher for one persistent `openLiveStream` session.
 *
 * Tick 1 runs the full `pineCtxToModel` and records a lightweight baseline; subsequent
 * forming-bar / new-bar ticks inspect only the last 1–2 elements of each time-series plot
 * (O(1) per plot instead of O(20k bars)) plus active drawing collections, emitting either:
 * - `{ kind: 'noop' }` when nothing visually changed (0 `postMessage`, 0 repaint),
 * - `{ kind: 'delta', delta }` carrying only the changed tail points / collections, or
 * - `{ kind: 'full', model }` whenever a structural edge case (e.g. `show_last`/`offset`
 *   window shift, new plot key, per-bar color activation, or active `bgcolor`/`plotshape`
 *   change) requires a fresh full model.
 */
export class LiveModelPatcher {
    private baseline: LiveBaseline | null = null;
    private lastModel: IndicatorModel | null = null;
    private readonly retainModel: boolean;

    constructor(opts: { retainModel?: boolean } = {}) {
        this.retainModel = opts.retainModel ?? true;
    }

    reset(): void {
        this.baseline = null;
        this.lastModel = null;
    }

    /** Process one streamed PineTS context. */
    process(ctx: unknown, instanceId: string, buildFull: (ctx: unknown) => IndicatorModel): LivePatchOutcome {
        const raw = (ctx ?? {}) as RawContext;
        const root = raw.fullContext ?? raw;
        const plotsObj = root.plots ?? {};

        if (!this.baseline) {
            return this.emitFull(root, plotsObj, ctx, instanceId, buildFull);
        }

        const delta = this.tryComputeDelta(this.baseline, root, plotsObj);
        if (delta === null) {
            return this.emitFull(root, plotsObj, ctx, instanceId, buildFull);
        }
        if (delta === 'noop') {
            return { kind: 'noop' };
        }
        if (this.retainModel && this.lastModel) {
            this.lastModel = applyModelDelta(this.lastModel, delta);
        }
        return { kind: 'delta', delta };
    }

    /** Convenience for in-process callers that want a full `IndicatorModel` without worker deltas. */
    processAsModel(ctx: unknown, instanceId: string, buildFull: (ctx: unknown) => IndicatorModel): IndicatorModel | null {
        const outcome = this.process(ctx, instanceId, buildFull);
        if (outcome.kind === 'noop') return null;
        if (outcome.kind === 'full') return outcome.model;
        return this.lastModel;
    }

    private emitFull(
        root: RawContext,
        plotsObj: Record<string, RawPlot | undefined>,
        ctx: unknown,
        instanceId: string,
        buildFull: (ctx: unknown) => IndicatorModel,
    ): LivePatchOutcome {
        const model = buildFull(ctx);
        this.lastModel = this.retainModel ? model : null;
        this.baseline = this.captureBaseline(root, plotsObj, model, instanceId);
        return { kind: 'full', model };
    }

    private captureBaseline(
        root: RawContext,
        plotsObj: Record<string, RawPlot | undefined>,
        model: IndicatorModel,
        instanceId: string,
    ): LiveBaseline | null {
        const plotKeys = Object.keys(plotsObj);
        const seriesTracks: Array<PointSeriesTrack | BarSeriesTrack> = [];
        const fillTracks: FillTrack[] = [];
        const barColorTracks: BarColorTrack[] = [];
        const tailGuardTracks: TailGuardTrack[] = [];
        const drawingPlots: DrawingPlotTrack[] = [];
        let seriesIdx = 0;
        let fillIdx = 0;
        let hasMarkerLabels = false;
        let hasHlines = false;
        let hasTrackPrices = false;
        let priceLineIdx = 0;

        for (const key of plotKeys) {
            const p = plotsObj[key] ?? {};
            const options = p.options ?? {};
            const style = asString(options.style);
            const cls = classifyStyle(style);
            const data = Array.isArray(p.data) ? p.data : [];
            const tailStart = Math.max(0, data.length - 2);
            const prefixCheckIdx = tailStart - 1;
            const prefixCheckTime = prefixCheckIdx >= 0 ? (data[prefixCheckIdx]?.time ?? NaN) : NaN;
            const showLast = asNumber(options.show_last);
            const offset = Math.trunc(asNumber(options.offset) ?? 0);

            switch (cls) {
                case 'skip':
                    break;
                case 'barcolor':
                    if (!displayIncludesPane(options.display)) break;
                    barColorTracks.push({
                        key,
                        prevLen: data.length,
                        prefixCheckIdx,
                        prefixCheckTime,
                        requiresFullOnLenChange: showLast !== undefined && showLast > 0,
                        prevTailSig: tailWindowSig(data, tailStart, 'barcolor'),
                    });
                    break;
                case 'fill': {
                    if (!displayIncludesPane(options.display)) break;
                    const fill = model.fills[fillIdx];
                    if (!fill) {
                        // Fill referenced unknown plots (skipped in toScene) — cannot track index alignment safely.
                        return null;
                    }
                    const mode: 'flat' | 'colors' | 'gradient' = fill.gradient ? 'gradient' : fill.colors ? 'colors' : 'flat';
                    fillTracks.push({
                        key,
                        fillIdx,
                        prevLen: data.length,
                        prefixCheckIdx,
                        prefixCheckTime,
                        mode,
                        flatColor: fill.color,
                        prevTailColors: fill.colors ? fill.colors.slice(tailStart) : undefined,
                        prevTailGradient: fill.gradient ? fill.gradient.slice(tailStart) : undefined,
                        prevTailStart: tailStart,
                    });
                    fillIdx += 1;
                    break;
                }
                case 'hline':
                    hasHlines = true;
                    if (displayIncludesPane(options.display)) priceLineIdx += 1;
                    break;
                case 'background':
                    if (!displayIncludesPane(options.display)) break;
                    tailGuardTracks.push({
                        key,
                        cls: 'background',
                        prevLen: data.length,
                        prefixCheckIdx,
                        prefixCheckTime,
                        requiresFullOnLenChange: showLast !== undefined && showLast > 0,
                        prevTailSig: tailWindowSig(data, tailStart, 'background'),
                    });
                    break;
                case 'markers':
                    if (!displayIncludesPane(options.display)) break;
                    hasMarkerLabels = true;
                    tailGuardTracks.push({
                        key,
                        cls: 'markers',
                        prevLen: data.length,
                        prefixCheckIdx,
                        prefixCheckTime,
                        requiresFullOnLenChange: (showLast !== undefined && showLast > 0) || offset !== 0,
                        prevTailSig: tailWindowSig(data, tailStart, 'markers'),
                    });
                    break;
                case 'drawing_line':
                case 'drawing_box':
                case 'label':
                case 'drawing_polyline':
                case 'linefill':
                case 'table':
                    drawingPlots.push({ key, cls, title: asString(p.title) ?? key });
                    break;
                default: {
                    const spec = model.series[seriesIdx];
                    if (!spec) return null;
                    if (cls === 'candle' || cls === 'bar') {
                        if (spec.kind !== 'candle' && spec.kind !== 'bar') return null;
                        // Only track compact bar arrays whose length matches raw data length.
                        if (spec.bars.length !== data.length) return null;
                        seriesTracks.push({
                            kind: 'bars',
                            key,
                            seriesIdx,
                            prevLen: data.length,
                            prefixCheckIdx,
                            prefixCheckTime,
                            hasBarColors: Array.isArray(spec.barColors),
                            requiresFullOnLenChange: showLast !== undefined && showLast > 0,
                            prevTailBars: spec.bars.slice(tailStart),
                            prevTailColors: spec.barColors ? spec.barColors.slice(tailStart) : undefined,
                            prevTailStart: tailStart,
                        });
                    } else {
                        if (!('points' in spec)) return null;
                        const expectedLen = data.length + Math.max(0, offset);
                        if (spec.points.length !== expectedLen) return null;
                        if (Math.abs(offset) > 256) return null;
                        const hasTrackPrice = hasVisibleTrackPrice(rawToPinePlot(key, p));
                        let trackPriceId: string | undefined;
                        if (hasTrackPrice) {
                            hasTrackPrices = true;
                            trackPriceId = model.priceLines[priceLineIdx]?.id;
                            priceLineIdx += 1;
                        }
                        const hasPerBarColor = spec.points.some((pt) => pt.color !== undefined);
                        const patchStart = offset === 0 ? tailStart : Math.max(0, tailStart + offset);
                        seriesTracks.push({
                            kind: 'points',
                            key,
                            seriesIdx,
                            prevLen: data.length,
                            prefixCheckIdx,
                            prefixCheckTime,
                            hasPerBarColor,
                            offset,
                            requiresFullOnLenChange: (showLast !== undefined && showLast > 0) || offset !== 0,
                            hasTrackPrice,
                            trackPriceId,
                            trackPriceTitle: asString(p.title) ?? key,
                            trackPriceWidth: asNumber(options.linewidth),
                            repColor: spec.style.color,
                            prevTail: spec.points.slice(patchStart),
                            prevTailStart: patchStart,
                        });
                    }
                    seriesIdx += 1;
                    break;
                }
            }
        }

        let sigDrawingLabels = '[]';
        if (drawingPlots.some((dp) => dp.cls === 'label')) {
            const ids = new IdentityMap();
            const dLabels: DrawingLabel[] = [];
            for (const dp of drawingPlots) {
                if (dp.cls === 'label') dLabels.push(...toLabels(rawToPinePlot(dp.key, plotsObj[dp.key]), instanceId, ids));
            }
            sigDrawingLabels = fastSig(dLabels);
        }

        return {
            instanceId,
            plotKeys,
            metaKey: metaKeyOf(root),
            seriesTracks,
            fillTracks,
            barColorTracks,
            tailGuardTracks,
            drawingPlots,
            hasMarkerLabels,
            hasHlines,
            hasTrackPrices,
            sigPriceLines: fastSig(model.priceLines),
            sigLines: fastSig(model.lines),
            sigBoxes: fastSig(model.boxes),
            sigLabels: fastSig(model.labels),
            sigDrawingLabels,
            sigPolylines: fastSig(model.polylines),
            sigLinefills: fastSig(model.linefills),
            sigTables: fastSig(model.tables),
            sigTrades: fastSig(model.trades),
            lastPriceLines: model.priceLines,
        };
    }

    /**
     * Try to compute a minimal delta against `b`.
     * Returns:
     * - `null` if anything requires a full rebuild,
     * - `'noop'` if nothing changed at all, or
     * - a non-empty `ModelDelta`.
     */
    private tryComputeDelta(
        b: LiveBaseline,
        root: RawContext,
        plotsObj: Record<string, RawPlot | undefined>,
    ): ModelDelta | 'noop' | null {
        if (metaKeyOf(root) !== b.metaKey) return null;
        const keys = Object.keys(plotsObj);
        if (keys.length !== b.plotKeys.length) return null;
        for (let i = 0; i < keys.length; i += 1) {
            if (keys[i] !== b.plotKeys[i]) return null;
        }

        const delta: ModelDelta = {};
        let anyChange = false;

        // 1. Check background / marker tail guards first (if an active bgcolor/plotshape changed
        // on the live bar, fall back to a full rebuild so spans & marker label ordering stay exact).
        for (const g of b.tailGuardTracks) {
            const data = plotsObj[g.key]?.data;
            if (!Array.isArray(data)) return null;
            if (g.requiresFullOnLenChange && data.length !== g.prevLen) return null;
            if (data.length < Math.max(0, g.prevLen - 1)) return null;
            const start = Math.max(0, g.prevLen - 2);
            if (g.prefixCheckIdx >= 0 && data[g.prefixCheckIdx]?.time !== g.prefixCheckTime) return null;
            if (!isTailMonotonic(data, start)) return null;
            const sig = tailWindowSig(data, start, g.cls);
            // When new inactive bars were appended, every new bar encodes `:;` (background) or `:0;` (markers).
            if (data.length === g.prevLen) {
                if (sig !== g.prevTailSig) return null;
            } else {
                // Verify prior tail segment unchanged (0 allocations) and newly appended bars are all inactive.
                const prevSigNow = tailWindowSig(data, start, g.cls, g.prevLen);
                if (prevSigNow !== g.prevTailSig) return null;
                for (let i = g.prevLen; i < data.length; i += 1) {
                    const d = data[i]!;
                    if (g.cls === 'background') {
                        if (d.value === true && normColor(d.options?.color)) return null;
                    } else {
                        const v = d.value;
                        if (v === true || (typeof v === 'number' && Number.isFinite(v) && v !== 0)) return null;
                    }
                }
            }
        }

        // 2. Series (line-like & candle/bar) tail deltas.
        const seriesDeltas: Array<SeriesPointsTailDelta | SeriesBarsTailDelta> = [];
        const trackPriceUpdates = new Map<string, { price: number; color?: string }>();
        const nextOffsetTails = new Map<PointSeriesTrack, SeriesPoint[]>();

        for (const tr of b.seriesTracks) {
            const data = plotsObj[tr.key]?.data;
            if (!Array.isArray(data)) return null;
            if (tr.requiresFullOnLenChange && data.length !== tr.prevLen) return null;
            if (data.length < Math.max(0, tr.prevLen - 1)) return null;
            const start = Math.max(0, tr.prevLen - 2);
            if (tr.prefixCheckIdx >= 0 && data[tr.prefixCheckIdx]?.time !== tr.prefixCheckTime) return null;
            if (!isTailMonotonic(data, start)) return null;

            if (tr.kind === 'points') {
                const newTail: SeriesPoint[] = [];
                let emitFromIndex = start;
                if (tr.offset === 0) {
                    for (let i = start; i < data.length; i += 1) {
                        const d = data[i]!;
                        if (!tr.hasPerBarColor && isVisibleColor(d.options?.color)) {
                            // Per-bar coloring activated on a previously flat-colored series → full rebuild.
                            return null;
                        }
                        newTail.push(convertPoint(d, tr.hasPerBarColor));
                    }
                } else {
                    // Same-length forming-bar tick on an offset plot: slot timestamps are unchanged
                    // (`tr.prevTail[k].time`), so re-time the converted shifted tail in O(|offset|).
                    emitFromIndex = tr.prevTailStart;
                    for (let k = 0; k < tr.prevTail.length; k += 1) {
                        const slot = emitFromIndex + k;
                        const srcIdx = slot - tr.offset;
                        const slotTime = tr.prevTail[k]!.time;
                        if (srcIdx >= 0 && srcIdx < data.length) {
                            const d = data[srcIdx]!;
                            if (!tr.hasPerBarColor && isVisibleColor(d.options?.color)) return null;
                            const pt = convertPoint(d, tr.hasPerBarColor);
                            newTail.push(pt.color !== undefined ? { time: slotTime, value: pt.value, color: pt.color } : { time: slotTime, value: pt.value });
                        } else {
                            newTail.push({ time: slotTime, value: null });
                        }
                    }
                    nextOffsetTails.set(tr, newTail);
                }
                let changed = data.length !== tr.prevLen || emitFromIndex !== tr.prevTailStart || newTail.length !== tr.prevTail.length;
                if (!changed) {
                    for (let i = 0; i < newTail.length; i += 1) {
                        if (!seriesPointEqual(newTail[i], tr.prevTail[i])) {
                            changed = true;
                            break;
                        }
                    }
                }
                if (changed) {
                    seriesDeltas.push({ seriesIdx: tr.seriesIdx, kind: 'points', fromIndex: emitFromIndex, points: newTail });
                    anyChange = true;
                }
                if (tr.hasTrackPrice && tr.trackPriceId) {
                    for (let i = data.length - 1; i >= 0; i -= 1) {
                        const d = data[i]!;
                        const v = d.value;
                        if (typeof v === 'number' && Number.isFinite(v)) {
                            trackPriceUpdates.set(tr.trackPriceId, {
                                price: v,
                                color: normColor(d.options?.color) ?? tr.repColor,
                            });
                            break;
                        }
                    }
                }
            } else {
                const newBars: OHLCV[] = [];
                const newColors: Array<CandleBarColor | null> = [];
                let sawColor = false;
                for (let i = start; i < data.length; i += 1) {
                    const d = data[i]!;
                    const v = d.value;
                    if (!Array.isArray(v) || v.length < 4) return null; // sparse hole → full rebuild
                    newBars.push({ time: d.time, open: v[0] ?? 0, high: v[1] ?? 0, low: v[2] ?? 0, close: v[3] ?? 0 });
                    const cc = convertCandleColor(d);
                    if (cc) sawColor = true;
                    if (tr.hasBarColors) newColors.push(cc);
                }
                if (!tr.hasBarColors && sawColor) return null;
                let changed = data.length !== tr.prevLen || start !== tr.prevTailStart || newBars.length !== tr.prevTailBars.length;
                if (!changed) {
                    for (let i = 0; i < newBars.length; i += 1) {
                        if (!ohlcvEqual(newBars[i], tr.prevTailBars[i])) {
                            changed = true;
                            break;
                        }
                        if (tr.hasBarColors && !candleColorEqual(newColors[i], tr.prevTailColors?.[i])) {
                            changed = true;
                            break;
                        }
                    }
                }
                if (changed) {
                    seriesDeltas.push({
                        seriesIdx: tr.seriesIdx,
                        kind: 'bars',
                        fromIndex: start,
                        bars: newBars,
                        ...(tr.hasBarColors ? { barColorsFromIndex: start, barColors: newColors } : {}),
                    });
                    anyChange = true;
                }
            }
        }
        if (seriesDeltas.length > 0) delta.series = seriesDeltas;

        // 3. Fills tail deltas.
        const fillDeltas: FillTailDelta[] = [];
        for (const ft of b.fillTracks) {
            const data = plotsObj[ft.key]?.data;
            if (!Array.isArray(data)) return null;
            if (data.length < Math.max(0, ft.prevLen - 1)) return null;
            const start = Math.max(0, ft.prevLen - 2);
            if (ft.prefixCheckIdx >= 0 && data[ft.prefixCheckIdx]?.time !== ft.prefixCheckTime) return null;
            if (!isTailMonotonic(data, start)) return null;

            if (ft.mode === 'flat') {
                for (let i = start; i < data.length; i += 1) {
                    const c = normColor(data[i]!.options?.color);
                    if (c !== undefined && c !== ft.flatColor) return null;
                    if (c === undefined && ft.flatColor !== undefined && data[i]!.options && 'color' in data[i]!.options!) return null;
                }
            } else if (ft.mode === 'colors') {
                const newTail: Array<string | null> = [];
                for (let i = start; i < data.length; i += 1) {
                    newTail.push(normColor(data[i]!.options?.color) ?? null);
                }
                let changed = data.length !== ft.prevLen || start !== ft.prevTailStart || newTail.length !== (ft.prevTailColors?.length ?? 0);
                if (!changed) {
                    for (let i = 0; i < newTail.length; i += 1) {
                        if (newTail[i] !== ft.prevTailColors?.[i]) {
                            changed = true;
                            break;
                        }
                    }
                }
                if (changed) {
                    fillDeltas.push({ fillIdx: ft.fillIdx, colorsFromIndex: start, colors: newTail });
                    anyChange = true;
                }
            } else {
                const newTail: Array<FillGradientStop | null> = [];
                for (let i = start; i < data.length; i += 1) {
                    newTail.push(convertGradient(data[i]!));
                }
                let changed = data.length !== ft.prevLen || start !== ft.prevTailStart || newTail.length !== (ft.prevTailGradient?.length ?? 0);
                if (!changed) {
                    for (let i = 0; i < newTail.length; i += 1) {
                        if (!gradientEqual(newTail[i], ft.prevTailGradient?.[i])) {
                            changed = true;
                            break;
                        }
                    }
                }
                if (changed) {
                    fillDeltas.push({ fillIdx: ft.fillIdx, gradientFromIndex: start, gradient: newTail });
                    anyChange = true;
                }
            }
        }
        if (fillDeltas.length > 0) delta.fills = fillDeltas;

        // 4. BarColors tail delta.
        if (b.barColorTracks.length > 0) {
            for (const bc of b.barColorTracks) {
                const data = plotsObj[bc.key]?.data;
                if (!Array.isArray(data)) return null;
                if (bc.requiresFullOnLenChange && data.length !== bc.prevLen) return null;
                if (data.length < Math.max(0, bc.prevLen - 1)) return null;
                const start = Math.max(0, bc.prevLen - 2);
                if (bc.prefixCheckIdx >= 0 && data[bc.prefixCheckIdx]?.time !== bc.prefixCheckTime) return null;
                if (!isTailMonotonic(data, start)) return null;
                const sig = tailWindowSig(data, start, 'barcolor');
                if (sig !== bc.prevTailSig) {
                    if (b.barColorTracks.length > 1) return null; // multiple barcolor plots: fall back cleanly
                    const entries: Array<{ time: number; color: string }> = [];
                    for (let i = start; i < data.length; i += 1) {
                        const d = data[i]!;
                        const color = normColor(d.options?.color);
                        if (color) entries.push({ time: d.time, color });
                    }
                    const fromTime = data[start]?.time ?? Number.POSITIVE_INFINITY;
                    delta.barColors = { fromTime, entries };
                    anyChange = true;
                }
            }
        }

        // 5. Trackprice updates on priceLines.
        let nextPriceLines: PriceLine[] | null = null;
        if (b.hasTrackPrices && trackPriceUpdates.size > 0) {
            let plChanged = false;
            const updated = b.lastPriceLines.map((pl) => {
                const upd = trackPriceUpdates.get(pl.id);
                if (upd !== undefined && (upd.price !== pl.price || (upd.color !== undefined && upd.color !== pl.color))) {
                    plChanged = true;
                    return { ...pl, price: upd.price, ...(upd.color !== undefined ? { color: upd.color } : {}) };
                }
                return pl;
            });
            if (plChanged) {
                nextPriceLines = updated;
                delta.priceLines = updated;
                anyChange = true;
            }
        }

        // 6. Active drawings (O(active objects), never O(20k bars)) + strategy trades.
        // Cache computed signatures so changed collections are NOT JSON.stringify'd a second time on commit.
        let nextSigLines: string | undefined;
        let nextSigBoxes: string | undefined;
        let nextSigLabels: string | undefined;
        let nextSigPolylines: string | undefined;
        let nextSigLinefills: string | undefined;
        let nextSigTables: string | undefined;

        if (b.drawingPlots.length > 0) {
            const ids = new IdentityMap();
            const lines: DrawingLine[] = [];
            const boxes: DrawingBox[] = [];
            const labels: DrawingLabel[] = [];
            const polylines: DrawingPolyline[] = [];
            const linefills: DrawingLinefill[] = [];
            const tables: DrawingTable[] = [];
            let hasDrawingLabelPlots = false;

            for (const dp of b.drawingPlots) {
                const plot = rawToPinePlot(dp.key, plotsObj[dp.key]);
                switch (dp.cls) {
                    case 'drawing_line':
                        lines.push(...toLines(plot, b.instanceId, ids));
                        break;
                    case 'drawing_box':
                        boxes.push(...toBoxes(plot, b.instanceId, ids));
                        break;
                    case 'label':
                        hasDrawingLabelPlots = true;
                        labels.push(...toLabels(plot, b.instanceId, ids));
                        break;
                    case 'drawing_polyline':
                        polylines.push(...toPolylines(plot, b.instanceId, ids));
                        break;
                    case 'linefill':
                        linefills.push(...toLinefills(plot, b.instanceId, ids));
                        break;
                    case 'table':
                        tables.push(...toTables(plot, b.instanceId, ids));
                        break;
                }
            }

            // If script mixes `label.new` AND `plotshape`/`plotchar` (both populate `model.labels`),
            // fall back to full ONLY when `label.new` actually changed (so ordering stays exact).
            if (hasDrawingLabelPlots && b.hasMarkerLabels) {
                const labelSig = fastSig(labels);
                if (labelSig !== b.sigDrawingLabels) return null;
            } else if (hasDrawingLabelPlots) {
                const sig = fastSig(labels);
                if (sig !== b.sigLabels) {
                    nextSigLabels = sig;
                    delta.labels = labels;
                    anyChange = true;
                }
            }

            const sigL = fastSig(lines);
            if (sigL !== b.sigLines) {
                nextSigLines = sigL;
                delta.lines = lines;
                anyChange = true;
            }
            const sigB = fastSig(boxes);
            if (sigB !== b.sigBoxes) {
                nextSigBoxes = sigB;
                delta.boxes = boxes;
                anyChange = true;
            }
            const sigP = fastSig(polylines);
            if (sigP !== b.sigPolylines) {
                nextSigPolylines = sigP;
                delta.polylines = polylines;
                anyChange = true;
            }
            const sigLf = fastSig(linefills);
            if (sigLf !== b.sigLinefills) {
                nextSigLinefills = sigLf;
                delta.linefills = linefills;
                anyChange = true;
            }
            const sigT = fastSig(tables);
            if (sigT !== b.sigTables) {
                nextSigTables = sigT;
                delta.tables = tables;
                anyChange = true;
            }
        }

        // Strategy trades.
        let nextSigTrades: string | undefined;
        if (root.strategy) {
            const trades = extractTrades(root);
            const sigTr = fastSig(trades);
            if (sigTr !== b.sigTrades) {
                nextSigTrades = sigTr;
                delta.trades = trades;
                anyChange = true;
            }
        }

        // Commit updated baseline state now that we know we are not falling back to full.
        for (const g of b.tailGuardTracks) {
            const data = plotsObj[g.key]!.data!;
            const nextTailStart = Math.max(0, data.length - 2);
            g.prevLen = data.length;
            g.prefixCheckIdx = nextTailStart - 1;
            g.prefixCheckTime = g.prefixCheckIdx >= 0 ? (data[g.prefixCheckIdx]?.time ?? NaN) : NaN;
            g.prevTailSig = tailWindowSig(data, nextTailStart, g.cls);
        }
        for (const tr of b.seriesTracks) {
            const data = plotsObj[tr.key]!.data!;
            const nextTailStart = Math.max(0, data.length - 2);
            tr.prevLen = data.length;
            tr.prefixCheckIdx = nextTailStart - 1;
            tr.prefixCheckTime = tr.prefixCheckIdx >= 0 ? (data[tr.prefixCheckIdx]?.time ?? NaN) : NaN;
            if (tr.kind === 'points') {
                if (tr.offset !== 0) {
                    const updatedTail = nextOffsetTails.get(tr);
                    if (updatedTail) tr.prevTail = updatedTail;
                } else {
                    tr.prevTailStart = nextTailStart;
                    const tail: SeriesPoint[] = [];
                    for (let i = nextTailStart; i < data.length; i += 1) tail.push(convertPoint(data[i]!, tr.hasPerBarColor));
                    tr.prevTail = tail;
                }
            } else {
                tr.prevTailStart = nextTailStart;
                const bars: OHLCV[] = [];
                const colors: Array<CandleBarColor | null> = [];
                for (let i = nextTailStart; i < data.length; i += 1) {
                    const d = data[i]!;
                    const v = d.value as number[];
                    bars.push({ time: d.time, open: v[0] ?? 0, high: v[1] ?? 0, low: v[2] ?? 0, close: v[3] ?? 0 });
                    if (tr.hasBarColors) colors.push(convertCandleColor(d));
                }
                tr.prevTailBars = bars;
                if (tr.hasBarColors) tr.prevTailColors = colors;
            }
        }
        for (const ft of b.fillTracks) {
            const data = plotsObj[ft.key]!.data!;
            const nextTailStart = Math.max(0, data.length - 2);
            ft.prevLen = data.length;
            ft.prefixCheckIdx = nextTailStart - 1;
            ft.prefixCheckTime = ft.prefixCheckIdx >= 0 ? (data[ft.prefixCheckIdx]?.time ?? NaN) : NaN;
            ft.prevTailStart = nextTailStart;
            if (ft.mode === 'colors') {
                const c: Array<string | null> = [];
                for (let i = nextTailStart; i < data.length; i += 1) c.push(normColor(data[i]!.options?.color) ?? null);
                ft.prevTailColors = c;
            } else if (ft.mode === 'gradient') {
                const g: Array<FillGradientStop | null> = [];
                for (let i = nextTailStart; i < data.length; i += 1) g.push(convertGradient(data[i]!));
                ft.prevTailGradient = g;
            }
        }
        for (const bc of b.barColorTracks) {
            const data = plotsObj[bc.key]!.data!;
            const nextTailStart = Math.max(0, data.length - 2);
            bc.prevLen = data.length;
            bc.prefixCheckIdx = nextTailStart - 1;
            bc.prefixCheckTime = bc.prefixCheckIdx >= 0 ? (data[bc.prefixCheckIdx]?.time ?? NaN) : NaN;
            bc.prevTailSig = tailWindowSig(data, nextTailStart, 'barcolor');
        }
        if (nextPriceLines) {
            b.lastPriceLines = nextPriceLines;
            b.sigPriceLines = fastSig(nextPriceLines);
        }
        if (nextSigLines !== undefined) b.sigLines = nextSigLines;
        if (nextSigBoxes !== undefined) b.sigBoxes = nextSigBoxes;
        if (nextSigLabels !== undefined) {
            b.sigLabels = nextSigLabels;
            b.sigDrawingLabels = nextSigLabels;
        }
        if (nextSigPolylines !== undefined) b.sigPolylines = nextSigPolylines;
        if (nextSigLinefills !== undefined) b.sigLinefills = nextSigLinefills;
        if (nextSigTables !== undefined) b.sigTables = nextSigTables;
        if (nextSigTrades !== undefined) b.sigTrades = nextSigTrades;

        return anyChange ? delta : 'noop';
    }
}

/**
 * Apply an incremental {@link ModelDelta} onto a cached {@link IndicatorModel} on the main
 * thread. Returns a fresh shallow-cloned outer model so downstream identity checks observe
 * the update. When `options.inPlace` is true (used by `PineWorkerEngine` which owns its
 * cached model), tail arrays are truncated and appended in place in O(delta) instead of
 * copying O(N) prefixes on every live tick.
 */
export function applyModelDelta(
    base: IndicatorModel,
    delta: ModelDelta,
    options?: { inPlace?: boolean },
): IndicatorModel {
    const inPlace = options?.inPlace === true;
    const next: IndicatorModel = { ...base };

    if (delta.series && delta.series.length > 0) {
        const series = base.series.slice();
        for (const sd of delta.series) {
            const cur = series[sd.seriesIdx];
            if (!cur) continue;
            if (sd.kind === 'points' && 'points' in cur) {
                let pts: typeof cur.points;
                if (inPlace) {
                    pts = cur.points;
                    if (sd.fromIndex < pts.length) pts.length = sd.fromIndex;
                } else {
                    pts = cur.points.slice(0, sd.fromIndex);
                }
                for (let i = 0; i < sd.points.length; i += 1) pts.push(sd.points[i]!);
                series[sd.seriesIdx] = { ...cur, points: pts };
            } else if (sd.kind === 'bars' && 'bars' in cur) {
                let bars: typeof cur.bars;
                if (inPlace) {
                    bars = cur.bars;
                    if (sd.fromIndex < bars.length) bars.length = sd.fromIndex;
                } else {
                    bars = cur.bars.slice(0, sd.fromIndex);
                }
                for (let i = 0; i < sd.bars.length; i += 1) bars.push(sd.bars[i]!);
                let barColors = cur.barColors;
                if (sd.barColors && sd.barColorsFromIndex !== undefined && Array.isArray(cur.barColors)) {
                    if (inPlace) {
                        barColors = cur.barColors;
                        if (sd.barColorsFromIndex < barColors.length) barColors.length = sd.barColorsFromIndex;
                    } else {
                        barColors = cur.barColors.slice(0, sd.barColorsFromIndex);
                    }
                    for (let i = 0; i < sd.barColors.length; i += 1) barColors.push(sd.barColors[i]!);
                }
                series[sd.seriesIdx] = { ...cur, bars, ...(barColors ? { barColors } : {}) };
            }
        }
        next.series = series;
    }

    if (delta.fills && delta.fills.length > 0) {
        const fills = base.fills.slice();
        for (const fd of delta.fills) {
            const cur = fills[fd.fillIdx];
            if (!cur) continue;
            const copy = { ...cur };
            if (fd.colors && fd.colorsFromIndex !== undefined && Array.isArray(cur.colors)) {
                let colors: typeof cur.colors;
                if (inPlace) {
                    colors = cur.colors;
                    if (fd.colorsFromIndex < colors.length) colors.length = fd.colorsFromIndex;
                } else {
                    colors = cur.colors.slice(0, fd.colorsFromIndex);
                }
                for (let i = 0; i < fd.colors.length; i += 1) colors.push(fd.colors[i]!);
                copy.colors = colors;
            }
            if (fd.gradient && fd.gradientFromIndex !== undefined && Array.isArray(cur.gradient)) {
                let gradient: typeof cur.gradient;
                if (inPlace) {
                    gradient = cur.gradient;
                    if (fd.gradientFromIndex < gradient.length) gradient.length = fd.gradientFromIndex;
                } else {
                    gradient = cur.gradient.slice(0, fd.gradientFromIndex);
                }
                for (let i = 0; i < fd.gradient.length; i += 1) gradient.push(fd.gradient[i]!);
                copy.gradient = gradient;
            }
            fills[fd.fillIdx] = copy;
        }
        next.fills = fills;
    }

    if (delta.barColors) {
        const prev = base.barColors ?? [];
        let cut = prev.length;
        while (cut > 0 && prev[cut - 1]!.time >= delta.barColors.fromTime) cut -= 1;
        let merged: typeof prev;
        if (inPlace && base.barColors) {
            merged = base.barColors;
            merged.length = cut;
        } else {
            merged = prev.slice(0, cut);
        }
        for (let i = 0; i < delta.barColors.entries.length; i += 1) merged.push(delta.barColors.entries[i]!);
        next.barColors = merged.length > 0 ? merged : undefined;
    }

    if (delta.backgrounds !== undefined) next.backgrounds = delta.backgrounds;
    if (delta.priceLines !== undefined) next.priceLines = delta.priceLines;
    if (delta.lines !== undefined) next.lines = delta.lines;
    if (delta.boxes !== undefined) next.boxes = delta.boxes;
    if (delta.labels !== undefined) next.labels = delta.labels;
    if (delta.polylines !== undefined) next.polylines = delta.polylines;
    if (delta.linefills !== undefined) next.linefills = delta.linefills;
    if (delta.tables !== undefined) next.tables = delta.tables;
    if (delta.trades !== undefined) next.trades = delta.trades.length > 0 ? delta.trades : undefined;

    return next;
}
