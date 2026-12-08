import { useEffect, useEffectEvent, useRef } from "react";
import { china } from "@esmjs/geo";
import { init, registerMap, use, type ComposeOption, type EChartsType } from "echarts/core";
import { MapChart, type MapSeriesOption } from "echarts/charts";
import { TooltipComponent, VisualMapComponent, type TooltipComponentOption, type VisualMapComponentOption } from "echarts/components";
import { SVGRenderer } from "echarts/renderers";

use([MapChart, TooltipComponent, VisualMapComponent, SVGRenderer]);
const mapName = "analytics-china";
registerMap(mapName, china as unknown as Parameters<typeof registerMap>[1]);

export type AnalyticsRegionValue = { name: string; ratio: number | null; users: number | null };
type MapOption = ComposeOption<MapSeriesOption | TooltipComponentOption | VisualMapComponentOption>;
const provinceNames = new Map(china.features.filter(feature => feature.properties.name).map(feature =>
  [shortRegionName(feature.properties.name), feature.properties.name]));
const percent = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2, style: "percent" });
const number = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 0 });

function shortRegionName(name: string) {
  return name.trim().replace(/(?:壮族自治区|回族自治区|维吾尔自治区|特别行政区|自治区|省|市)$/, "");
}

export function regionMapData(rows: AnalyticsRegionValue[]) {
  const metric = rows.some(row => row.ratio !== null) ? "ratio" : "users";
  const values = new Map<string, number>();
  for (const row of rows) {
    const name = provinceNames.get(shortRegionName(row.name));
    const value = row[metric];
    if (!name || value === null || !Number.isFinite(value)) continue;
    // Conflicting aliases stay uncoloured while the source rows remain in the adjacent table.
    const previous = values.get(name);
    values.set(name, previous !== undefined && previous !== value ? NaN : value);
  }
  return { metric, data: [...values].map(([name, value]) => ({ name, value })) };
}

export function AnalyticsRegionMap({ rows }: { rows: AnalyticsRegionValue[] }) {
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<EChartsType | null>(null);
  const redraw = useEffectEvent(() => {
    const element = container.current!;
    const chart = instance.current!;
    const style = getComputedStyle(element);
    const color = (name: string) => style.getPropertyValue(name).trim();
    const { metric, data } = regionMapData(rows);
    const format = (value: number) => metric === "ratio" ? percent.format(value) : number.format(value);
    const finite = data.filter(point => Number.isFinite(point.value)).map(point => point.value);
    const option: MapOption = {
      animation: false,
      textStyle: { fontFamily: style.fontFamily, fontSize: 12, color: color("--gray-11") },
      tooltip: {
        trigger: "item",
        renderMode: "richText",
        backgroundColor: color("--panel-bg"),
        borderColor: color("--gray-7"),
        borderWidth: 0.5,
        textStyle: { color: color("--gray-12"), fontSize: 12 },
        formatter: params => {
          const item = Array.isArray(params) ? params[0] : params;
          return `${item.name}\n${typeof item.value === "number" && Number.isFinite(item.value)
            ? `${metric === "ratio" ? "占比" : "人数"}  ${format(item.value)}` : "暂无数据"}`;
        },
      },
      visualMap: {
        show: finite.length > 0,
        type: "continuous",
        min: 0,
        max: Math.max(...finite, metric === "ratio" ? 0.01 : 1),
        calculable: false,
        orient: "horizontal",
        left: "center",
        bottom: 4,
        itemWidth: 10,
        itemHeight: 120,
        text: [metric === "ratio" ? "占比" : "人数", ""],
        textStyle: { color: color("--gray-11"), fontSize: 12 },
        formatter: value => format(Number(value)),
        inRange: { color: [color("--blue-3"), color("--blue-6"), color("--blue-9")] },
        outOfRange: { color: color("--gray-3") },
      },
      series: [{
        type: "map",
        map: mapName,
        roam: false,
        selectedMode: false,
        layoutCenter: ["50%", "44%"],
        layoutSize: "92%",
        label: { show: false },
        itemStyle: { areaColor: color("--gray-3"), borderColor: color("--panel-bg"), borderWidth: 0.5 },
        emphasis: { label: { show: false }, itemStyle: { borderColor: color("--blue-9"), borderWidth: 0.5 } },
        data,
      }],
    };
    chart.setOption(option, { notMerge: true });
  });
  useEffect(() => {
    const element = container.current!;
    const chart = init(element, undefined, { renderer: "svg" });
    instance.current = chart;
    const draw = () => redraw();
    const resize = new ResizeObserver(() => { chart.resize(); });
    resize.observe(element);
    const theme = element.closest(".radix-themes");
    const appearance = new MutationObserver(draw);
    if (theme) appearance.observe(theme, { attributes: true, attributeFilter: ["class", "style"] });
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", draw);
    return () => {
      resize.disconnect();
      appearance.disconnect();
      media.removeEventListener("change", draw);
      chart.dispose();
      instance.current = null;
    };
  }, []);
  useEffect(() => { redraw(); }, [rows]);
  return <div ref={container} className="analytics-region-map" role="img" aria-label="地域分布地图"
    style={{ width: "100%", height: 320, minWidth: 0 }} />;
}
