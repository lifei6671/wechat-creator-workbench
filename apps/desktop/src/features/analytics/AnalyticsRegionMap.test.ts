import { expect, it } from "vitest";
import { regionMapData } from "./AnalyticsRegionMap";

it("matches province aliases and preserves a real zero without inventing unknown regions", () => {
  const result = regionMapData([
    { name: "广东", ratio: .2, users: null }, { name: "广西壮族自治区", ratio: .1, users: null },
    { name: "台湾", ratio: 0, users: null }, { name: "未知", ratio: .3, users: null },
    { name: "海外", ratio: .01, users: null },
  ]);
  expect(result.metric).toBe("ratio");
  expect(result.data).toEqual(expect.arrayContaining([
    { name: "广东省", value: .2 }, { name: "广西壮族自治区", value: .1 }, { name: "台湾省", value: 0 },
  ]));
  expect(result.data).toHaveLength(3);
});

it("uses actual headcounts only when ratios are absent and leaves conflicting aliases without a value", () => {
  expect(regionMapData([{ name: "北京", ratio: null, users: 12 }])).toEqual({
    metric: "users", data: [{ name: "北京市", value: 12 }],
  });
  const result = regionMapData([{ name: "广东", ratio: .2, users: null }, { name: "广东省", ratio: .3, users: null }]);
  expect(result.data).toHaveLength(1);
  expect(result.data[0].value).toBeNaN();
});
