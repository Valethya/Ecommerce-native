import sharp from "sharp";
import { vi } from "vitest";
import { AdminAccountModel, AdminSessionModel, AdminSecurityEventModel } from "../src/admin/models.js";
import { CatalogImage } from "../src/catalog/models.js";
import mongoose from "mongoose";
import { generate } from "otplib";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { ensureAdminIndexes } from "../src/admin/indexes.js";
import { CatalogEventModel, CatalogProductModel, CatalogVariantModel } from "../src/catalog/models.js";
import { connectDatabase, disconnectDatabase } from "../src/db/mongoose.js";

const config = {
  bootstrapToken: "test-bootstrap-token-that-is-long-enough",
  mfaEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
  totpIssuer: "Ecommerce Native Test",
  secureCookies: false
};
const app = createApp({ adminAuth: config });
beforeAll(async () => {
  await connectDatabase("mongodb://127.0.0.1:27017/ecommerce_native_f1d_edit_test?replicaSet=rs0");
  await ensureAdminIndexes();

});
beforeEach(async () => {
  await mongoose.connection.db!.dropDatabase();
  await ensureAdminIndexes();
});
afterAll(async () => { await disconnectDatabase(); });

async function owner() {
  const pending = await request(app).post("/admin/auth/bootstrap/owner")
    .set("x-admin-bootstrap-token", config.bootstrapToken)
    .send({ name: "Owner", email: "owner@example.test", password: "owner password 123" });
  expect(pending.status).toBe(201);
  const agent = request.agent(app);
  const activated = await agent.post("/admin/auth/bootstrap/owner/activate")
    .set("x-admin-bootstrap-token", config.bootstrapToken)
    .send({ accountId: pending.body.accountId, totp: await generate({ secret: pending.body.mfa.secret }) });
  expect(activated.status).toBe(200);
  const cookie = activated.headers["set-cookie"] as unknown as string[];
  const csrf = cookie.map(c => /^admin_csrf=([^;]+)/.exec(c)?.[1]).find(Boolean);
  expect(csrf).toBeTruthy();
  return { agent, csrf: csrf! };
}

describe("F1-D transactional catalog edits", () => {
  it("requires authenticated MFA-backed session and CSRF", async () => {
    const product = await CatalogProductModel.create({ name: "Item", slug: "item" });
    const unauthenticated = await request(app).patch("/admin/catalog/products/" + product.id).send({ name: "Changed" });
    expect(unauthenticated.status).toBe(401);
    const admin = await owner();
    const missingCsrf = await admin.agent.patch("/admin/catalog/products/" + product.id).send({ name: "Changed" });
    expect(missingCsrf.status).toBe(403);
    expect((await CatalogProductModel.findById(product.id))!.name).toBe("Item");
  });

  it("updates a product and variant atomically with attributable audit events", async () => {
    const admin = await owner();
    const created = await admin.agent.post("/admin/catalog/products").set("x-csrf-token", admin.csrf)
      .send({ name: "Item", slug: "item" });
    expect(created.status).toBe(201);
    const productId = created.body.id as string;
    const variant = await CatalogVariantModel.findOne({ productId });
    expect(variant).toBeTruthy();

    const productEdit = await admin.agent.patch("/admin/catalog/products/" + productId)
      .set("x-csrf-token", admin.csrf).send({ name: "Updated", slug: "updated" });
    expect(productEdit.status).toBe(200);
    const variantEdit = await admin.agent.patch("/admin/catalog/products/" + productId + "/variants/" + variant!.id)
      .set("x-csrf-token", admin.csrf)
      .send({ sku: " ab-01 ", priceMinor: 1990, purchaseLimit: 4, active: true });
    expect(variantEdit.status).toBe(200);
    expect((await CatalogVariantModel.findById(variant!.id))!.sku).toBe("AB-01");
    expect((await CatalogProductModel.findById(productId))!.slug).toBe("updated");
    const events = await CatalogEventModel.find({}).lean();
    expect(events.map(e => e.action)).toEqual(expect.arrayContaining(["product.created", "product.updated", "variant.updated"]));
    expect(events.every(e => e.actorId)).toBe(true);
  });

  it("rejects invalid variant changes without modifying data or writing audit", async () => {
    const admin = await owner();
    const created = await admin.agent.post("/admin/catalog/products").set("x-csrf-token", admin.csrf)
      .send({ name: "Item", slug: "item" });
    const variant = await CatalogVariantModel.findOne({ productId: created.body.id });
    const initialEvents = await CatalogEventModel.countDocuments();
    const result = await admin.agent.patch("/admin/catalog/products/" + created.body.id + "/variants/" + variant!.id)
      .set("x-csrf-token", admin.csrf).send({ purchaseLimit: 0 });
    expect(result.status).toBe(400);
    expect((await CatalogVariantModel.findById(variant!.id))!.purchaseLimit).toBe(50);
    expect(await CatalogEventModel.countDocuments()).toBe(initialEvents);
  });

  it("enforces unique SKUs at the database boundary", async () => {
    const admin = await owner();
    const ids: string[] = [];
    for (const slug of ["one", "two"]) {
      const created = await admin.agent.post("/admin/catalog/products").set("x-csrf-token", admin.csrf)
        .send({ name: slug, slug });
      ids.push(created.body.id);
    }
    const variants = await Promise.all(ids.map(id => CatalogVariantModel.findOne({ productId: id })));
    const endpoint = (i: number) => "/admin/catalog/products/" + ids[i] + "/variants/" + variants[i]!.id;
    const first = await admin.agent.patch(endpoint(0)).set("x-csrf-token", admin.csrf).send({ sku: "DUPLICATE" });
    const second = await admin.agent.patch(endpoint(1)).set("x-csrf-token", admin.csrf).send({ sku: "duplicate" });
    expect(first.status).toBe(200);
    expect(second.status).toBe(409);
    expect((await CatalogVariantModel.findById(variants[1]!.id))!.sku).toBeNull();
  });
  it("creates a variant with an audited immutable combination and rejects duplicate combinations", async () => {
    const admin = await owner();
    const created = await admin.agent.post("/admin/catalog/products").set("x-csrf-token", admin.csrf)
      .send({ name: "Simple", slug: "simple" });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const first = await admin.agent.post("/admin/catalog/products/" + id + "/variants")
      .set("x-csrf-token", admin.csrf)
      .send({ optionValues: {}, priceMinor: 1200, sku: "new-sku", active: false });
    expect(first.status).toBe(409);
    expect(await CatalogVariantModel.countDocuments({ productId: id })).toBe(1);
    expect(await CatalogEventModel.countDocuments({ action: "variant.created" })).toBe(0);
  });

  it("does not mutate option identity of an existing variant", async () => {
    const admin = await owner();
    const created = await admin.agent.post("/admin/catalog/products").set("x-csrf-token", admin.csrf)
      .send({ name: "Simple", slug: "simple" });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const result = await admin.agent.patch("/admin/catalog/products/" + id + "/options")
      .set("x-csrf-token", admin.csrf)
      .send({ options: [{ name: "Size", values: ["M"] }] });
    expect(result.status).toBe(422);
    expect((await CatalogProductModel.findById(id))!.options).toHaveLength(0);
    expect(await CatalogEventModel.countDocuments({ action: "product.options_updated" })).toBe(0);
  });

  it("rejects a conflicting product slug without leaving an audit event", async () => {
    const admin = await owner();
    const ids: string[] = [];
    for (const slug of ["alpha", "beta"]) {
      const created = await admin.agent.post("/admin/catalog/products")
        .set("x-csrf-token", admin.csrf).send({ name: slug, slug });
      expect(created.status).toBe(201);
      ids.push(created.body.id as string);
    }
    const edit = await admin.agent.patch("/admin/catalog/products/" + ids[1])
      .set("x-csrf-token", admin.csrf).send({ slug: "alpha" });
    expect(edit.status).toBe(409);
    expect((await CatalogProductModel.findById(ids[1]))!.slug).toBe("beta");
    expect(await CatalogEventModel.countDocuments({ action: "product.updated" })).toBe(0);
  });

  it("creates, archives and restores a collection with audit and rejects duplicate slugs", async () => {
    const admin = await owner();
    const created = await admin.agent.post("/admin/catalog/collections")
      .set("x-csrf-token", admin.csrf).send({ name: "Seasonal", slug: "seasonal", position: 2 });
    expect(created.status).toBe(201);
    const duplicate = await admin.agent.post("/admin/catalog/collections")
      .set("x-csrf-token", admin.csrf).send({ name: "Duplicate", slug: "seasonal" });
    expect(duplicate.status).toBe(409);
    const archived = await admin.agent.patch("/admin/catalog/collections/" + created.body.id)
      .set("x-csrf-token", admin.csrf).send({ status: "archived" });
    expect(archived.status).toBe(200);
    const restored = await admin.agent.patch("/admin/catalog/collections/" + created.body.id)
      .set("x-csrf-token", admin.csrf).send({ status: "active" });
    expect(restored.status).toBe(200);
    expect(await CatalogEventModel.countDocuments({ entityType: "collection" })).toBe(3);
  });

});

const root = "/admin/catalog/products";
async function draft() {
  const { agent, csrf } = await owner();
  const headers = { "x-csrf-token": csrf };
  const created = await agent.post(root).set(headers).send({ name: "Item", slug: "item" }).expect(201);
  const productId = created.body.id;
  const variant = await CatalogVariantModel.findOne({ productId }).orFail();
  const path = root + "/" + productId;
  return { agent, headers, path, productId, variant, offer: path + "/variants/" + variant.id };
}

it("preserves ordered identities across explicit draft conversions and concurrent inserts", async () => {
  const { agent, headers, path, productId, variant, offer } = await draft();
  await CatalogVariantModel.updateOne({ _id: variant.id }, { hasOrderHistory: true });
  await agent.patch(offer).set(headers).send({ active: true, sku: "original", priceMinor: 101 }).expect(200);
  const options = [{ name: "Tamaño", values: ["M", "L"] }];
  await agent.patch(path + "/options").set(headers).set("If-Match", (await agent.get(path)).headers.etag!).send({ options, seed: { Tamaño: "M" } }).expect(200);
  await agent.patch(offer).set(headers).send({ active: true }).expect(422);
  const create = () => agent.post(path + "/variants").set(headers)
    .send({ optionValues: { Tamaño: "L" }, priceMinor: 120, active: true });
  expect((await Promise.all([create(), create()])).map(r => r.status).sort()).toEqual([201, 409]);
  await agent.patch(path + "/options").set(headers).set("If-Match", (await agent.get(path)).headers.etag!).send({ options: [], seed: {} }).expect(200);
  await agent.patch(offer).set(headers).send({ active: true }).expect(200);
  expect(await CatalogVariantModel.countDocuments({ productId })).toBe(3);
  expect(await CatalogVariantModel.findById(variant.id).lean()).toMatchObject({
    hasOrderHistory: true, optionKey: "[]", sku: "ORIGINAL", priceMinor: 101, active: true
  });
});

it("serializes concurrent slug and SKU claims", async () => {
  const { agent, headers, offer } = await draft();
  const create = () => agent.post(root).set(headers).send({ name: "Other", slug: "other" });
  const results = await Promise.all([create(), create()]);
  expect(results.map(r => r.status).sort()).toEqual([201, 409]);
  const productId = results.find(r => r.status === 201)!.body.id;
  const other = await CatalogVariantModel.findOne({ productId }).orFail();
  const edits = await Promise.all([offer, root + "/" + productId + "/variants/" + other.id]
    .map(path => agent.patch(path).set(headers).send({ sku: "sku" })));
  expect(edits.map(r => r.status).sort()).toEqual([200, 409]);
  expect(await CatalogEventModel.countDocuments({ action: "variant.updated" })).toBe(1);
});

it("rolls back the aggregate and its initial variant if audit fails", async () => {
  const { agent, csrf } = await owner();
  const spy = vi.spyOn(CatalogEventModel, "create").mockRejectedValueOnce(new Error("audit unavailable"));
  try {
    await agent.post(root).set("x-csrf-token", csrf).send({ name: "Item", slug: "item" }).expect(500);
    expect(spy).toHaveBeenCalled();
  } finally { spy.mockRestore(); }
  expect(await CatalogProductModel.countDocuments()).toBe(0);
  expect(await CatalogVariantModel.countDocuments()).toBe(0);
  expect(await CatalogEventModel.countDocuments()).toBe(0);
});

it("denies read-only mutations and access after permission revocation", async () => {
  const { agent, headers, path } = await draft();
  await AdminAccountModel.updateOne({}, { role: "collaborator", permissions: ["catalog:read"] });
  await agent.get(path).expect(200);
  await agent.put(path + "/collections").set(headers).send({ collections: [] }).expect(403);
  await agent.post(path + "/images").set(headers).send({}).expect(403);
  await AdminAccountModel.updateOne({}, { permissions: ["inventory:manage"] });
  await agent.get(path).expect(403);
});

it("validates real media, references, publication, fallback, retirement and restoration", async () => {
  const { agent, headers, path, offer, variant } = await draft();
  const status = (action: unknown) => agent.post(path + "/status").set(headers).send({ action });
  await status(["publish"]).expect(400);
  await status("publish").expect(422);
  const png = await sharp({ create: { width: 1700, height: 12, channels: 3, background: "red" } }).png().toBuffer();
  const upload = (input: Buffer) => agent.post(path + "/images").set(headers).type("image/png").send(input);
  await upload(Buffer.from("invalid")).expect(422);
  const first = (await upload(png).expect(200)).body.primaryImageAssetId;
  await request(app).get("/catalog/images/" + first).expect(404);
  await agent.patch(offer).set(headers).send({ priceMinor: 10, active: true, imageAssetId: first }).expect(200);
  const replaced = await agent.put(path + "/images/" + first).set(headers).type("image/png").send(png).expect(200);
  const second = replaced.body.primaryImageAssetId;
  expect((await CatalogVariantModel.findById(variant.id))!.imageAssetId).toBe(second);
  expect(await CatalogImage.findById(first)).toBeNull();
  const third = (await upload(png)).body.images[1].assetId;
  const gallery = async (ids: string[]) => agent.put(path + "/gallery").set(headers)
    .set("If-Match", (await agent.get(path)).headers.etag!)
    .send({ images: ids.map(assetId => ({ assetId })), primaryImageAssetId: ids[0] ?? null });
  expect((await gallery([first])).status).toBe(422);
  expect((await gallery([third, second])).status).toBe(200);
  expect((await gallery([third])).status).toBe(200);
  expect((await CatalogVariantModel.findById(variant.id))!.imageAssetId).toBeNull();
  const assign = (id: string) => agent.put(path + "/collections").set(headers).send({ collections: [{ id, position: 3 }] });
  await assign(variant.id).expect(422);
  const c = await agent.post("/admin/catalog/collections").set(headers).send({ name: "Summer", slug: "summer" });
  await assign(c.body.id).expect(200);
  await status("publish").expect(200);
  expect((await gallery([])).status).toBe(422);
  const img = await request(app).get("/catalog/images/" + third).expect(200);
  expect(await sharp(img.body).metadata()).toMatchObject({ format: "webp", width: 1600 });
  const listing = await request(app).get("/catalog/products?collection=summer").expect(200);
  expect(listing.body.products[0].variants[0].imageAssetId).toBe(third);
  await agent.patch(path).set(headers).send({ purchaseLimit: 8 }).expect(200);
  expect((await CatalogVariantModel.findById(variant.id))!.purchaseLimit).toBe(8);
  await agent.patch(offer).set(headers).send({ active: false }).expect(200);
  expect((await agent.get(path)).body.product.status).toBe("draft");
  await agent.patch(offer).set(headers).send({ active: true }).expect(200);
  await status("publish").expect(200);
  await status("unpublish").expect(200);
  await status("publish").expect(200);
  await status("archive").expect(200);
  await request(app).get("/catalog/images/" + third).expect(404);
  await status("publish").expect(409);
  expect((await status("restore").expect(200)).body.status).toBe("draft");
});

it("protects the active cap under racing draft activations", async () => {
  const { agent, headers, path, productId } = await draft();
  const values = Array.from({ length: 101 }, (_, i) => String(i));
  await CatalogProductModel.updateOne({ _id: productId }, { options: [{ name: "Size", values }] });
  const variants = await CatalogVariantModel.insertMany(values.map((Size, i) => ({
    productId, optionValues: { Size }, optionKey: JSON.stringify([["size", Size]]), active: i < 99, priceMinor: 10
  })));
  const edits = await Promise.all(variants.slice(-2).map(v =>
    agent.patch(path + "/variants/" + v._id).set(headers).send({ active: true })));
  expect(edits.map(r => r.status).sort()).toEqual([200, 422]);
  expect(await CatalogVariantModel.countDocuments({ productId, active: true })).toBe(100);
});

it("rolls back media on audit failure and enforces twelve assets", async () => {
  const { agent, headers, path } = await draft();
  const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "blue" } }).png().toBuffer();
  const upload = () => agent.post(path + "/images").set(headers).type("image/png").send(png);
  const spy = vi.spyOn(CatalogEventModel, "create").mockRejectedValueOnce(new Error("audit unavailable"));
  try { await upload().expect(500); } finally { spy.mockRestore(); }
  expect(await CatalogImage.countDocuments()).toBe(0);
  expect((await agent.get(path)).body.product.images).toHaveLength(0);
  for (let i = 0; i < 12; i++) await upload().expect(200);
  await upload().expect(422);
  expect(await CatalogImage.countDocuments()).toBe(12);
  expect(await CatalogEventModel.countDocuments({ action: "product.upload" })).toBe(12);
  const event = await CatalogEventModel.findOne({ action: "product.upload" }).lean();
  expect(event).toMatchObject({ actorName: "Owner", actorEmail: "owner@example.test", result: "succeeded" });
  expect(event!.sessionId).toBeTruthy();
  expect(event!.requestId).toBe(event!.correlationId);
});

it("rejects stale gallery removal without deleting a concurrent upload", async () => {
  const { agent, headers, path } = await draft();
  const png = await sharp({ create: { width: 3, height: 3, channels: 3, background: "red" } }).png().toBuffer();
  const upload = () => agent.post(path + "/images").set(headers).type("image/png").send(png).expect(200);
  const first = (await upload()).body;
  const tag = (await agent.get(path)).headers.etag!;
  await upload();
  const rejection = await agent.put(path + "/gallery").set(headers).set("If-Match", tag).send(first).expect(412);
  const event = await AdminSecurityEventModel.findOne({ "metadata.requestId": rejection.headers["x-request-id"] });
  expect(event).toMatchObject({ result: "rejected", metadata: { reason: "stale_product" } });
  await agent.put(path + "/gallery").set(headers).send(first).expect(428);
  expect(await CatalogImage.countDocuments()).toBe(2);
  expect(await CatalogEventModel.countDocuments({ action: "product.gallery" })).toBe(0);
});

it("rejects replayed conversion after activation and preserves the original offer", async () => {
  const { agent, headers, path, productId } = await draft();
  const payload = { options: [{ name: "Size", values: ["L"] }], seed: { Size: "L" } };
  const tag = (await agent.get(path)).headers.etag!;
  const convert = () => agent.patch(path + "/options").set(headers).set("If-Match", tag).send(payload);
  await convert().expect(200);
  const selected = await CatalogVariantModel.findOne({ productId, "optionValues.Size": "L" }).orFail();
  await agent.patch(path + "/variants/" + selected.id).set(headers).send({ priceMinor: 199, active: true }).expect(200);
  await convert().expect(412);
  expect((await CatalogVariantModel.findById(selected.id))!.active).toBe(true);
  expect(await CatalogEventModel.countDocuments({ action: "product.options_updated" })).toBe(1);
});

it("rejects an upload if the authenticated session is revoked during decoding", async () => {
  const { agent, headers, path } = await draft();
  const png = await sharp({ create: { width: 3, height: 3, channels: 3, background: "blue" } }).png().toBuffer();
  const prototype = Object.getPrototypeOf(sharp(png));
  const original = prototype.metadata;
  const decoder = vi.spyOn(prototype, "metadata").mockImplementationOnce(async function (this: ReturnType<typeof sharp>) {
    await AdminSessionModel.updateMany({}, { revokedAt: new Date() });
    return original.call(this);
  });
  try {
    await agent.post(path + "/images").set(headers).type("image/png").send(png).expect(401);
  } finally { decoder.mockRestore(); }
  expect(await CatalogImage.countDocuments()).toBe(0);
  expect(await CatalogEventModel.countDocuments({ action: "product.upload" })).toBe(0);
});

it("rolls back the seed, retirements and all related events if the retirement audit fails", async () => {
  const { agent, headers, path, productId, offer, variant } = await draft();
  await agent.patch(offer).set(headers).send({ priceMinor: 125, active: true }).expect(200);
  const tag = (await agent.get(path)).headers.etag!;
  const before = await CatalogEventModel.countDocuments();
  const spy = vi.spyOn(CatalogEventModel, "insertMany").mockRejectedValueOnce(new Error("late audit failure"));
  try {
    await agent.patch(path + "/options").set(headers).set("If-Match", tag)
      .send({ options: [{ name: "Size", values: ["L"] }], seed: { Size: "L" } }).expect(500);
    expect(spy).toHaveBeenCalled();
  } finally { spy.mockRestore(); }
  expect(await CatalogVariantModel.countDocuments({ productId })).toBe(1);
  expect((await CatalogVariantModel.findById(variant.id))!.active).toBe(true);
  expect(await CatalogEventModel.countDocuments()).toBe(before);
  expect((await agent.get(path)).headers.etag).toBe(tag);
});

it("serializes competing conversions based on the same product version", async () => {
  const { agent, headers, path, productId } = await draft();
  const tag = (await agent.get(path)).headers.etag!;
  const attempts = await Promise.all(["M", "L"].map(Size =>
    agent.patch(path + "/options").set(headers).set("If-Match", tag)
      .send({ options: [{ name: "Size", values: [Size] }], seed: { Size } })));
  expect(attempts.map(r => r.status).sort()).toEqual([200, 412]);
  expect(await CatalogVariantModel.countDocuments({ productId })).toBe(2);
  expect(await CatalogEventModel.countDocuments({ action: "product.options_updated" })).toBe(1);
});

it("rejects cross-product media and variants without changing the other product", async () => {
  const { agent, headers, path, variant } = await draft();
  const png = await sharp({ create: { width: 3, height: 3, channels: 3, background: "red" } }).png().toBuffer();
  const image = (await agent.post(path + "/images").set(headers).type("image/png").send(png)).body;
  const other = root + "/" + (await agent.post(root).set(headers).send({ name: "Other", slug: "other" })).body.id;
  const detail = await agent.get(other).expect(200);
  await agent.put(other + "/gallery").set(headers).set("If-Match", detail.headers.etag!).send(image).expect(422);
  await agent.patch(other + "/variants/" + variant.id).set(headers).send({ priceMinor: 20 }).expect(404);
  await agent.patch(other + "/variants/" + detail.body.variants[0]._id).set(headers)
    .send({ imageAssetId: image.primaryImageAssetId }).expect(422);
  expect((await agent.get(other)).body).toEqual(detail.body);
  expect((await CatalogVariantModel.findById(variant.id))!.priceMinor).toBe(0);
});

it("guards collection replacement and rejects duplicate references", async () => {
  const { agent, headers, path } = await draft();
  const c = await agent.post("/admin/catalog/collections").set(headers).send({ name: "Sale", slug: "sale" });
  const membership = { id: c.body.id, position: 10 };
  const update = () => agent.put(path + "/collections").set(headers);
  const old = (await agent.get(path)).headers.etag!;
  await update().send({ collections: [membership, membership] }).expect(422);
  await update().send({ collections: [membership] }).expect(200);
  await update().set("If-Match", old).send({ collections: [] }).expect(412);
  await update().send({ collections: [] }).expect(428);
  const detail = await agent.get(path);
  expect(detail.body.product.collectionIds).toEqual([c.body.id]);
  await update().set("If-Match", detail.headers.etag!).send({ collections: [] }).expect(200);
  expect((await agent.get(path)).body.product.collectionIds).toEqual([]);
});

it("records rejected publication separately from committed domain events", async () => {
  const { agent, headers, path, productId } = await draft();
  const rejected = await agent.post(path + "/status").set(headers).send({ action: "publish" }).expect(422);
  expect(await AdminSecurityEventModel.findOne({ "metadata.requestId": rejected.headers["x-request-id"] })).toMatchObject({
    targetId: productId, result: "rejected", action: "catalog.write", metadata: { reason: "invalid_gallery_size" }
  });
  expect(await CatalogEventModel.countDocuments({ action: "product.publish" })).toBe(0);
});
