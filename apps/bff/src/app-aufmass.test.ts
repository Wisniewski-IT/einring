import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { connect, fakeFetch, json, testApp, testEnv } from "./test-utils.js";

describe("aufmass", () => {
  const V1 = "/index.php/apps/tables/api/1";
  const CTX = "/ocs/v2.php/apps/tables/api/2/contexts";
  const ocs = (data: unknown, status = 200) =>
    json({ ocs: { meta: { status: "ok", statuscode: status }, data } }, status);

  const columns = [
    { id: 1, title: "Kbez", type: "text", subtype: "line", orderWeight: 0 },
    { id: 2, title: "Anz", type: "number", orderWeight: 1 },
    { id: 3, title: "Verbaut", type: "number", orderWeight: 2 },
    { id: 4, title: "Entfällt", type: "selection", subtype: "check", orderWeight: 3 },
  ];
  // `original` is hidden in the view (absent from view columns) but present on
  // the table — the BFF resolves it via the table column list.
  const tableColumns = [
    ...columns,
    { id: 5, title: "original", type: "selection", subtype: "check", orderWeight: 4 },
  ];
  const row10 = {
    id: 10,
    tableId: 7,
    createdAt: "2026-11-10T08:00:00Z",
    createdBy: "frodo",
    lastEditAt: "2026-11-11T09:00:00Z",
    lastEditBy: "sam",
    data: [
      { columnId: 1, value: "KR" },
      { columnId: 2, value: 10 },
      { columnId: 3, value: 4 },
      { columnId: 4, value: false },
      { columnId: 5, value: true },
    ],
  };
  const row11 = {
    id: 11,
    tableId: 7,
    data: [
      { columnId: 1, value: "extra" },
      { columnId: 5, value: false },
    ],
  };

  const config9 = () => loadConfig({ ...testEnv(), MODULE_AUFMASS_APPLICATION_ID: "9" });

  /** Context 9 with a single view node carrying Anz+Verbaut columns. */
  const appFetch = (verbaut = 4) =>
    fakeFetch((url, init) => {
      if (url.endsWith(`${CTX}/9`)) {
        return ocs({ id: 9, name: "Aufmaß", nodes: { 12: { node_id: 5, node_type: 1 } } });
      }
      if (url.endsWith(`${V1}/views/5`)) return json({ id: 5, title: "UG.50", tableId: 7 });
      if (url.endsWith(`${V1}/views/5/columns`)) return json(columns);
      if (url.endsWith(`${V1}/views/5/rows`)) return json([row10, row11]);
      if (url.endsWith(`${V1}/tables/7/columns`)) return json(tableColumns);
      if (url.includes("/ocs/v2.php/cloud/users/")) return ocs({ displayname: "Sam Gamgee" });
      if (url.endsWith(`${V1}/rows/10`) && init?.method === "PUT") {
        return json({
          ...row10,
          data: row10.data.map((d) => (d.columnId === 3 ? { ...d, value: verbaut } : d)),
        });
      }
      return json({ error: `unexpected ${init?.method ?? "GET"} ${url}` }, 500);
    });

  it("answers 424 when the application id is not configured", async () => {
    const { app, auth } = await testApp({ config: loadConfig(testEnv()) });
    const res = await app.inject({ method: "GET", url: "/api/aufmass", headers: auth });
    expect(res.statusCode).toBe(424);
    expect(res.json().error).toMatch(/not configured/);
  });

  it("computes restmenge and exposes row meta (wer/wann)", async () => {
    const { app, auth, store, secrets } = await testApp({
      config: config9(),
      fetchImpl: appFetch(),
    });
    connect(store, secrets);
    const res = await app.inject({
      method: "GET",
      url: "/api/aufmass/nodes/view/5",
      headers: auth,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.columns.at(-1)).toEqual({
      id: -1,
      title: "restmenge",
      type: "computed",
      computed: true,
    });
    expect(body.rows[0].cells["-1"]).toBe(6);
    expect(body.rows[0]).toMatchObject({
      createdBy: "frodo",
      lastEditBy: "sam",
      lastEditAt: "2026-11-11T09:00:00Z",
      lastEditByDisplayName: "Sam Gamgee",
    });
  });

  it("flags `original` rows via the hidden marker column and strips it", async () => {
    const { app, auth, store, secrets } = await testApp({
      config: config9(),
      fetchImpl: appFetch(),
    });
    connect(store, secrets);
    const res = await app.inject({
      method: "GET",
      url: "/api/aufmass/nodes/view/5",
      headers: auth,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    // marker column hidden from the grid; flag resolved via the table columns
    expect(body.columns.some((c: { id: number }) => c.id === 5)).toBe(false);
    expect(body.rows[0].original).toBe(true);
    expect(body.rows[1].original).toBe(false);
  });

  it("recomputes restmenge on row update", async () => {
    const { app, auth, store, secrets } = await testApp({
      config: config9(),
      fetchImpl: appFetch(7),
    });
    connect(store, secrets);
    const res = await app.inject({
      method: "PATCH",
      url: "/api/aufmass/rows/10",
      headers: auth,
      payload: { data: { "3": 7 } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().cells["-1"]).toBe(3);
    expect(res.json().original).toBe(true);
  });

  it("omits restmenge when planned/verbaut columns are absent", async () => {
    const fetchImpl = fakeFetch((url) => {
      if (url.endsWith(`${V1}/views/5`)) return json({ id: 5, title: "Einbauteile" });
      if (url.endsWith(`${V1}/views/5/columns`)) {
        return json([{ id: 1, title: "Komponente", type: "text" }]);
      }
      if (url.endsWith(`${V1}/views/5/rows`)) return json([{ id: 1, tableId: 7, data: [] }]);
      return json({ error: `unexpected ${url}` }, 500);
    });
    const { app, auth, store, secrets } = await testApp({ config: config9(), fetchImpl });
    connect(store, secrets);
    const res = await app.inject({
      method: "GET",
      url: "/api/aufmass/nodes/view/5",
      headers: auth,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().columns.some((c: { computed?: boolean }) => c.computed)).toBe(false);
  });
});
