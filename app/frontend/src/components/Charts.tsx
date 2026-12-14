import { Box, Typography } from '@mui/material';
import { blueberryTwilightPalette } from '@mui/x-charts/colorPalettes';
import { LineChart, lineClasses } from '@mui/x-charts/LineChart';
import type { Series } from '../api';
import { toChartData, type ChartSeries } from '../chartData';
import { NONE, formatMs } from '../format';
import { PHONE, restless, useTokens } from '../theme';
import { StatusIcon } from './common';

const ROW = { display: 'grid', gridTemplateColumns: '120px minmax(0, 1fr) 80px', alignItems: 'center', gap: '12px', [PHONE]: { gridTemplateColumns: '90px minmax(0, 1fr) 64px' } };

interface RowProps {
  title: string;
  times: Date[];
  series: ChartSeries[];
  colors: string[];
  format: (v: number) => string;
  zeroNote?: string;
  legend?: boolean;
  note?: string;
}

export function Row({ title, times, series, colors, format, zeroNote, legend, note }: RowProps) {
  const peakOf = (list: ChartSeries[]): number => Math.max(0, ...list.flatMap((s) => s.data.map((v) => v ?? 0)));
  // A dashed series is a limit: it widens the axis but is not the peak shown.
  const peak = peakOf(series.filter((s) => !s.dashed));
  const hasLimit = series.some((s) => s.dashed);
  const label = `${legend ? `${title} over time, ${series.map((s) => `${s.label} peak ${format(peakOf([s]))}`).join(', ')}` : `${title} over time, peak ${format(peak)}`}${hasLimit ? ', the dashed line is the limit' : ''}${note ? `, ${note}` : ''}`;
  const showZero = zeroNote && peak === 0 && times.length > 0;
  return (
    <Box sx={{ ...ROW, py: 1, borderTop: 1, borderColor: 'divider', '&:first-of-type': { borderTop: 0 } }}>
      <Typography component="h3" sx={{ fontSize: 13 }} color="text.secondary">
        {title}
        {legend && (
          <Box component="span" sx={{ display: 'flex', flexWrap: 'wrap', gap: '0 8px', mt: '2px' }}>
            {series.map((s, i) => (
              <Box component="span" key={s.label} sx={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: 12 }}>
                <Box component="span" aria-hidden="true" sx={{ width: 10, height: 3, borderRadius: 1, bgcolor: colors[i % colors.length] }} />
                {s.label}
              </Box>
            ))}
          </Box>
        )}
      </Typography>
      <Box role="img" aria-label={label} sx={{ minWidth: 0 }}>
        <LineChart
          height={64}
          margin={{ top: 4, bottom: 2, left: 0, right: 0 }}
          hideLegend
          colors={colors}
          xAxis={[{ data: times, scaleType: 'time', position: 'none', valueFormatter: (d: Date) => d.toLocaleTimeString() }]}
          yAxis={[{ min: 0, max: peakOf(series) === 0 ? 1 : undefined, position: 'none' }]}
          series={series.map(({ dashed, ...s }) => ({ ...s, id: dashed ? 'limit' : s.label, curve: 'linear', showMark: false, connectNulls: true, area: series.length === 1 || (!dashed && series.filter((o) => !o.dashed).length === 1), valueFormatter: (v: number | null) => (v == null ? NONE : format(v)) }))}
          sx={{ [`& .${lineClasses.area}`]: { fillOpacity: 0.15, filter: 'none' }, [`& .${lineClasses.line}[data-series-id="limit"]`]: { strokeDasharray: '5 4' } }}
        />
      </Box>
      <Typography component="span" sx={{ textAlign: 'right', fontSize: 15, fontWeight: 600, display: 'flex', flexDirection: 'column', alignItems: 'flex-end' }}>
        {showZero ? (
          <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: 13 }}>
            <StatusIcon tone="success" size={12} />
            {zeroNote}
          </Box>
        ) : (
          <>
            <Box component="span" sx={{ fontSize: 11, fontWeight: 400, color: restless('muted') }}>
              peak
            </Box>
            {format(peak)}
          </>
        )}
      </Typography>
      {note && (
        <Typography component="span" sx={{ gridColumn: '1 / -1', textAlign: 'right', fontSize: 12, color: restless('muted') }}>
          {note}
        </Typography>
      )}
    </Box>
  );
}

export function Charts({ series, labelOf }: { series: Series[]; labelOf: (item: number | null) => string }) {
  const tokens = useTokens();
  // With one item the whole-run series would draw the same line twice.
  const shown = series.filter((s) => s.item !== null).length === 1 ? series.filter((s) => s.item !== null) : series;
  const data = toChartData(shown, labelOf);
  const colors = [tokens.series, ...blueberryTwilightPalette(tokens.mode)];
  const first = data.times[0];
  const last = data.times[data.times.length - 1];
  return (
    <Box>
      {data.rate.length > 1 && (
        <Box component="ul" aria-label="Series" sx={{ listStyle: 'none', m: 0, mb: 1, p: 0, display: 'flex', flexWrap: 'wrap', gap: '4px 16px', fontSize: 13 }}>
          {data.rate.map((s, i) => (
            <Box component="li" key={s.label} sx={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              <Box component="span" aria-hidden="true" sx={{ width: 12, height: 3, borderRadius: 1, bgcolor: colors[i % colors.length] }} />
              {s.label}
            </Box>
          ))}
        </Box>
      )}
      <Row title="Rate, req/s" times={data.times} series={data.rate} colors={colors} format={(v) => `${Number(v.toFixed(1))}/s`} />
      <Row title="p95, ms" times={data.times} series={data.p95} colors={colors} format={formatMs} />
      <Row title="Errors per 5 s" times={data.times} series={data.errors} colors={colors} format={(v) => String(v)} zeroNote="None" />
      {first && last && (
        <Box sx={{ ...ROW, pt: '2px' }}>
          <span />
          <Box sx={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, color: restless('muted') }}>
            <span>{first.toLocaleTimeString()}</span>
            <span>{last.toLocaleTimeString()}</span>
          </Box>
          <span />
        </Box>
      )}
    </Box>
  );
}
