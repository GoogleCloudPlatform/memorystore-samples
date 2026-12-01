/*
 * Copyright 2026 Google LLC
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const SCRIPT_PATH = path.resolve(
  __dirname,
  "../../main/resources/static/script.js"
);
const SCRIPT_SOURCE = fs.readFileSync(SCRIPT_PATH, "utf8");

function matchesSelector(node, selector) {
  if (!node || node.nodeType !== 1) {
    return false;
  }
  if (selector.startsWith(".")) {
    const className = selector.slice(1);
    return node.className.split(/\s+/).includes(className);
  }
  return node.tagName.toLowerCase() === selector.toLowerCase();
}

function makeElement(tagName = "div") {
  let text = "";
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    value: "",
    disabled: false,
    className: "",
    dataset: {},
    style: { display: "block" },
    parentNode: null,
    children: [],
    listeners: {},
    get textContent() {
      if (this.children.length === 0) {
        return text;
      }
      return this.children.map((child) => child.textContent).join("");
    },
    set textContent(value) {
      text = String(value ?? "");
      this.children = [];
    },
    get innerHTML() {
      return "";
    },
    set innerHTML(_value) {
      throw new Error("innerHTML assignment is disallowed; use DOM APIs instead");
    },
    addEventListener(event, handler) {
      this.listeners[event] = handler;
    },
    appendChild(child) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    },
    querySelectorAll(selector) {
      const matches = [];
      const visit = (nodes) => {
        for (const child of nodes) {
          if (matchesSelector(child, selector)) {
            matches.push(child);
          }
          if (child.children && child.children.length > 0) {
            visit(child.children);
          }
        }
      };
      visit(this.children);
      return matches;
    },
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    },
    remove() {
      if (!this.parentNode) {
        return;
      }
      const idx = this.parentNode.children.indexOf(this);
      if (idx !== -1) {
        this.parentNode.children.splice(idx, 1);
      }
      this.parentNode = null;
    },
  };
  return el;
}

function loadScript(
  fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({}) })
) {
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, makeElement());
    }
    return elements.get(id);
  };

  const sandbox = {
    window: {
      location: { origin: "http://localhost:8080" },
      addEventListener() {},
    },
    document: {
      getElementById: getEl,
      createElement: (tag) => makeElement(tag),
      createTextNode: (value) => ({
        nodeType: 3,
        textContent: String(value ?? ""),
        parentNode: null,
      }),
    },
    fetch: fetchImpl,
    console: { log() {}, error() {} },
  };

  vm.createContext(sandbox);
  vm.runInContext(SCRIPT_SOURCE, sandbox, { filename: "script.js" });
  return { sandbox, getEl };
}

test("createItemElement renders untrusted fields via textContent without innerHTML", () => {
  const { sandbox } = loadScript();
  const payload = {
    id: `1"><img src=x onerror=alert(1)>`,
    name: `<img src=x onerror=alert('name')>`,
    price: `9.99</span><script>evil()</script>`,
    description: `<svg onload="alert('desc')">`,
  };

  const el = sandbox.createItemElement(payload);

  assert.equal(el.dataset.id, payload.id);
  assert.equal(el.querySelector(".id").textContent, payload.id);
  assert.equal(el.querySelector(".name").textContent, payload.name);
  assert.equal(el.querySelector(".price").textContent, `$${payload.price}`);
  assert.equal(
    el.querySelector(".description").textContent,
    payload.description
  );
  assert.equal(el.querySelector(".delete-btn").textContent, "Delete item");
});

test("createItemElement handles nullish field values safely", () => {
  const { sandbox } = loadScript();
  const el = sandbox.createItemElement({
    id: null,
    name: undefined,
    price: null,
    description: undefined,
  });

  assert.equal(el.dataset.id, "");
  assert.equal(el.querySelector(".id").textContent, "");
  assert.equal(el.querySelector(".name").textContent, "");
  assert.equal(el.querySelector(".price").textContent, "$");
  assert.equal(el.querySelector(".description").textContent, "");
});

test("search rejects blank input and URL-encodes item IDs", async () => {
  const requestedUrls = [];
  const { sandbox, getEl } = loadScript(async (url) => {
    requestedUrls.push(url);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id: 7,
        name: "Widget",
        price: 12.5,
        description: "Safe",
        fromCache: true,
      }),
    };
  });

  getEl("search-input").value = "   ";
  await sandbox.search();
  assert.equal(requestedUrls.length, 0);
  assert.equal(getEl("error-msg").textContent, "Please enter an item ID");

  getEl("search-input").value = "42/../admin?debug=1";
  await sandbox.search();
  assert.deepEqual(requestedUrls, [
    "http://localhost:8080/api/item/42%2F..%2Fadmin%3Fdebug%3D1",
  ]);
  assert.equal(getEl("items").querySelectorAll(".item").length, 1);
  assert.equal(getEl("items").querySelector(".name").textContent, "Widget");
});

test("deleteItem URL-encodes special IDs and removes only the matching .item", async () => {
  const requests = [];
  const { sandbox, getEl } = loadScript(async (url, options) => {
    requests.push({ url, method: options?.method });
    return {
      ok: true,
      status: 200,
      json: async () => ({ id: targetId }),
    };
  });

  const targetId = `42/"quoted"/../x`;
  const otherId = "99";
  const itemsContainer = getEl("items");

  const nonItemBanner = makeElement("div");
  nonItemBanner.className = "banner";
  nonItemBanner.dataset.id = targetId;
  itemsContainer.appendChild(nonItemBanner);

  itemsContainer.appendChild(
    sandbox.createItemElement({
      id: targetId,
      name: "Target",
      price: 5,
      description: "Delete me",
    })
  );
  itemsContainer.appendChild(
    sandbox.createItemElement({
      id: otherId,
      name: "Keep",
      price: 10,
      description: "Stay",
    })
  );

  await sandbox.deleteItem(targetId);

  assert.deepEqual(requests, [
    {
      url: "http://localhost:8080/api/item/delete/42%2F%22quoted%22%2F..%2Fx",
      method: "DELETE",
    },
  ]);
  assert.equal(getEl("success-msg").textContent, "Item deleted successfully");
  const remainingItems = itemsContainer.querySelectorAll(".item");
  assert.equal(remainingItems.length, 1);
  assert.equal(remainingItems[0].dataset.id, otherId);
  assert.equal(itemsContainer.querySelectorAll(".banner").length, 1);
});

test("apiRequest preserves status and server error payloads on failure", async () => {
  const { sandbox: s400, getEl: getEl400 } = loadScript(async () => ({
    ok: false,
    status: 400,
    json: async () => ({ error: "Bad Request" }),
  }));
  assert.equal(await s400.apiRequest("/item/create", { method: "POST" }), null);
  assert.equal(
    getEl400("error-msg").textContent,
    "Request failed (400): Bad Request"
  );

  const { sandbox: s404, getEl: getEl404 } = loadScript(async () => ({
    ok: false,
    status: 404,
    json: async () => {
      throw new SyntaxError("Unexpected end of JSON input");
    },
  }));
  assert.equal(await s404.apiRequest("/item/999"), null);
  assert.equal(getEl404("error-msg").textContent, "Item not found");

  const { sandbox: s500, getEl: getEl500 } = loadScript(async () => ({
    ok: false,
    status: 500,
    json: async () => {
      throw new SyntaxError("Unexpected token");
    },
  }));
  assert.equal(await s500.apiRequest("/item/1"), null);
  assert.equal(
    getEl500("error-msg").textContent,
    "Request failed with status 500"
  );
});
