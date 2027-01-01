import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { build } from "esbuild";

const { outputFiles } = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export { default as React } from "react";
      export { renderToStaticMarkup } from "react-dom/server.edge";
      export { configureHaloWorkflowClient } from "@/services/halo-api";
      export { useDispatchStore as store } from "@/stores/useDispatchStore";
      export { TicketList } from "@/components/tickets/TicketListDnd";
    `,
  },
  alias: { bifrost: "data:text/javascript,export const tables = {}" },
  bundle: true,
  format: "esm",
  write: false,
  define: { "process.env.NODE_ENV": '"production"' },
});
const source = Buffer.from(outputFiles[0].contents).toString("base64");
const { React, renderToStaticMarkup, configureHaloWorkflowClient, store, TicketList } =
  await import(`data:text/javascript;base64,${source}`);

// Static rendering normally reads Zustand's initial snapshot. Render the loaded page.
mock.method(React, "useSyncExternalStore", (_, getSnapshot) => getSnapshot());

function tickets(length, firstId = 1) {
  return Array.from({ length }, (_, index) => ({
    id: firstId + index,
    summary: "Synthetic",
    dateoccurred: "2026-01-01",
    lastactiondate: "2026-01-01",
  }));
}

async function load(lists, pageSize = 100) {
  store.setState({
    ...store.getInitialState(),
    selectedTicketAreaId: 7,
    selectedListIds: lists.map((_, index) => index + 1),
    pageSize,
  });
  configureHaloWorkflowClient({
    async listTickets({ list_id, ticket_area_id, page_no, page_size }) {
      assert.equal(ticket_area_id, 7);
      assert.equal(page_size, pageSize);
      const list = lists[list_id - 1];
      return {
        page_no,
        page_size,
        record_count: list.length,
        tickets: list.slice((page_no - 1) * page_size, page_no * page_size),
      };
    },
  });
  await store.getState().loadTicketsForLists();
}

function render() {
  assert.equal(store.getState().ticketsError, null);
  return renderToStaticMarkup(React.createElement(TicketList));
}

function checkPager(previous, next) {
  const html = render();
  for (const [name, enabled] of [["Previous", previous], ["Next", next]]) {
    const button = html.match(new RegExp(`<button[^>]*title="${name} page"[^>]*>`));
    assert.ok(button, `Missing ${name} on page ${store.getState().currentPage}`);
    assert.equal(button[0].includes("disabled="), !enabled, name);
  }
}

async function navigate(page) {
  store.getState().setPage(page);
  await setImmediate();
  assert.equal(store.getState().currentPage, page);
}

for (const size of [100, 25]) {
  test(`a full page of ${size} can advance to the final ticket and return`, async () => {
    await load([tickets(size + 1)], size);
    checkPager(false, true);
    assert.equal(store.getState().totalRecords, size + 1);
    await navigate(2);
    checkPager(true, false);
    assert.deepEqual(store.getState().haloTickets.map(({ id }) => id), [size + 1]);
    assert.ok(render().includes(`>${size + 1} Tickets<`));
    await navigate(1);
    checkPager(false, true);
    assert.equal(store.getState().haloTickets.length, size);
  });
}

test("empty, short and exact pages have no next page", async () => {
  for (const count of [0, 1, 99, 100]) {
    await load([tickets(count)]);
    assert.equal(store.getState().totalRecords, count);
    assert.ok(!render().includes('title="Next page"'));
  }
});

test("two identical lists page together and count each visible ticket once", async () => {
  const list = tickets(101);
  await load([list, list]);
  checkPager(false, true);
  assert.ok(render().includes(">100 Tickets on this page<"));
  await navigate(2);
  checkPager(true, false);
  assert.ok(render().includes(">1 Ticket on this page<"));
  assert.equal(store.getState().haloTickets[0]._listName, "List 1, List 2");
  await navigate(1);
  checkPager(false, true);
});

test("two disjoint lists of 60 fit in one request per list", async () => {
  await load([tickets(60), tickets(60, 61)]);
  assert.equal(store.getState().haloTickets.length, 120);
  assert.ok(render().includes(">120 Tickets on this page<"));
  assert.ok(!render().includes('title="Next page"'));
});

test("an exhausted list does not hide the longest list's full last page", async () => {
  await load([tickets(1), tickets(75)], 25);
  await navigate(2);
  checkPager(true, true);
  await navigate(3);
  checkPager(true, false);
  assert.equal(store.getState().haloTickets.length, 25);
  store.getState().selectLists([1]);
  await setImmediate();
  assert.equal(store.getState().currentPage, 1);
  assert.ok(render().includes(">1 Ticket<"));
  assert.ok(!render().includes('title="Next page"'));
});

test("a response without metadata leaves a way back without inventing a total", async () => {
  await load([tickets(101)]);
  configureHaloWorkflowClient({ listTickets: async () => ({ tickets: tickets(1, 101) }) });
  await navigate(2);
  checkPager(true, false);
  assert.ok(render().includes(">1 Ticket on this page<"));
});

test("a late refresh cannot replace the next page with the previous page", async () => {
  await load([tickets(101)]);
  let finishRefresh;
  configureHaloWorkflowClient({
    listTickets: ({ page_no }) => page_no === 1
      ? new Promise(resolve => { finishRefresh = resolve; })
      : { record_count: 101, tickets: tickets(1, 101) },
  });
  const refresh = store.getState().refreshTickets();
  await navigate(2);
  finishRefresh({ record_count: 100, tickets: tickets(100) });
  await refresh;
  assert.equal(store.getState().haloTickets[0].id, 101);
  checkPager(true, false);
});

for (const change of ["page", "list"]) {
  test(`retrying a failed ${change} change keeps stale tickets hidden`, async (t) => {
    await load([tickets(101)]);
    t.mock.method(console, "error", () => {});
    configureHaloWorkflowClient({
      async listTickets() { throw new Error("Synthetic failure"); },
    });
    if (change === "page") store.getState().setPage(2);
    else store.getState().selectLists([2]);
    await setImmediate();
    assert.equal(store.getState().ticketsError, "Synthetic failure");

    let finishRetry;
    configureHaloWorkflowClient({
      listTickets: () => new Promise(resolve => { finishRetry = resolve; }),
    });
    const retry = store.getState().refreshTickets();
    const pending = render();
    assert.ok(pending.includes("Loading tickets..."));
    assert.ok(!pending.includes("<tbody>"));
    assert.ok(!pending.includes(">0 Tickets<"));

    const total = change === "page" ? 101 : 1;
    finishRetry({ record_count: total, tickets: tickets(1, 101) });
    await retry;
    assert.equal(store.getState().totalRecords, total);
    assert.deepEqual(store.getState().haloTickets.map(({ id }) => id), [101]);
    if (change === "page") checkPager(true, false);
    else assert.ok(render().includes(">1 Ticket<"));
  });
}
