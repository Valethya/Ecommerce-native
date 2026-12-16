import { raw, Router } from "express";
import mongoose from "mongoose";
import sharp from "sharp";
import { z } from "zod";
import type { AdminAuthConfig } from "../admin/config.js";
import { asyncRoute, objectIdText } from "../admin/http-helpers.js";
import { createRequireAuth, createRequireCsrf } from "../admin/middleware.js";
import { catalogError, catalogActor, checkVersion } from "./audit.js";
import { CatalogCollectionModel, CatalogEventModel, CatalogImage, CatalogProductModel, CatalogVariantModel, MAX_PRODUCT_IMAGES } from "./models.js";
import { CatalogValidationError } from "./validation.js";

const id = z.string().regex(/^[a-f0-9]{24}$/);
const gallery = z.strictObject({
  images: z.array(z.strictObject({ assetId: id, alt: z.string().max(500).default("") })).max(MAX_PRODUCT_IMAGES),
  primaryImageAssetId: id.nullable()
});
const memberships = z.strictObject({
  collections: z.array(z.strictObject({ id, position: z.int() }))
});

export function imageReader(publicOnly: boolean) {
  return asyncRoute(async (req, res) => {
    const assetId = objectIdText(req.params.assetId);
    if (!assetId) return catalogError(res, 404, "image_not_found");
    const product = await CatalogProductModel.findOne({
      "images.assetId": assetId, ...(publicOnly ? { status: "active" } : {})
    }, { _id: 1 });
    const asset = product && await CatalogImage.findOne({ _id: assetId, productId: product._id });
    if (!asset) return catalogError(res, 404, "image_not_found");
    res.set("Cache-Control", "no-store").type("image/webp").send(asset.bytes);
  });
}

async function optimize(input: Buffer, mime: string) {
  const image = sharp(input, { limitInputPixels: 16000000, failOn: "warning" });
  const meta = await image.metadata();
  if (!["jpeg", "png", "webp"].includes(meta.format) || mime !== "image/" + meta.format ||
      (meta.pages ?? 1) !== 1) throw new CatalogValidationError("invalid_image");
  return image.rotate().resize(1600, 1600, { fit: "inside", withoutEnlargement: true })
    .webp({ quality: 82 }).toBuffer();
}

export function createAssetRouter(config: AdminAuthConfig) {
  const router = Router();
  const auth = createRequireAuth(config);
  const write = [auth("catalog:manage"), createRequireCsrf()];
  router.get("/images/:assetId", auth("catalog:read"), imageReader(false));

  const mutate = (operation: "upload" | "gallery" | "collections") => asyncRoute(async (req, res) => {
    const productId = objectIdText(req.params.productId);
    if (!productId) return catalogError(res, 400, "invalid_product");
    const replace = req.params.assetId;
    let bytes: Buffer | undefined;
    if (operation === "upload") {
      if (!Buffer.isBuffer(req.body)) return catalogError(res, 400, "invalid_image");
      try { bytes = await optimize(req.body, req.get("content-type") ?? ""); }
      catch { return catalogError(res, 422, "invalid_image"); }
    }
    try {
      const result = await mongoose.connection.transaction(async session => {
        const actor = await catalogActor(res, session);
        const product = await CatalogProductModel.findById(productId).session(session).lean();
        if (!product) return null;
        checkVersion(req, product, operation === "gallery" ||
          (operation === "collections" && product.collectionIds.length > 0));
        let before, after;
        if (operation === "collections") {
          const { collections } = memberships.parse(req.body);
          const collectionIds = collections.map(c => c.id);
          if (await CatalogCollectionModel.countDocuments({ _id: { $in: collectionIds } }).session(session) !== collectionIds.length) {
            throw new CatalogValidationError("invalid_membership");
          }
          before = { collectionIds: product.collectionIds, collectionPositions: product.collectionPositions };
          after = { collectionIds, collectionPositions: Object.fromEntries(collections.map(c => [c.id, c.position])) };
        } else {
          before = gallery.parse({ images: product.images, primaryImageAssetId: product.primaryImageAssetId });
          const oldIds = before.images.map(i => i.assetId);
          after = operation === "gallery" ? gallery.parse(req.body) : structuredClone(before);
          let replacement: string | null = null;
          if (bytes) {
            if (replace ? !oldIds.includes(String(replace)) : oldIds.length >= MAX_PRODUCT_IMAGES) {
              throw new CatalogValidationError("invalid_gallery_change");
            }
            const [asset] = await CatalogImage.create([{ productId, bytes }], { session });
            replacement = String(asset!._id);
            if (replace) after.images[oldIds.indexOf(String(replace))]!.assetId = replacement;
            else after.images.push({ assetId: replacement, alt: "" });
            if (!after.primaryImageAssetId || after.primaryImageAssetId === replace) after.primaryImageAssetId = replacement;
          }
          const ids = after.images.map(i => i.assetId);
          if (new Set(ids).size !== ids.length || ids.some(i => i !== replacement && !oldIds.includes(i)) ||
              (ids.length ? !ids.includes(after.primaryImageAssetId ?? "") : product.status === "active" || after.primaryImageAssetId !== null)) {
            throw new CatalogValidationError("invalid_gallery");
          }
          const removed = oldIds.filter(i => !ids.includes(i));
          if (removed.length) {
            const filter = { productId, imageAssetId: { $in: removed } };
            const linked = await CatalogVariantModel.find(filter).session(session).lean();
            if (linked.length) {
              await CatalogVariantModel.updateMany(filter, { $set: { imageAssetId: replacement }, $inc: { __v: 1 } }, { session });
              await CatalogEventModel.insertMany(linked.map(v => ({
                ...actor, action: "variant.updated", entityType: "variant", entityId: v._id,
                before: { imageAssetId: v.imageAssetId }, after: { imageAssetId: replacement }
              })), { session });
            }
            await CatalogImage.deleteMany({ productId, _id: { $in: removed } }, { session });
          }
        }
        const updated = await CatalogProductModel.updateOne({ _id: productId, __v: product.__v },
          { $set: after, $inc: { __v: 1 } }, { session });
        if (!updated.modifiedCount) throw new CatalogValidationError("stale_product");
        await CatalogEventModel.create([{
          ...actor, entityId: productId, entityType: "product", action: "product." + operation, before, after
        }], { session });
        return after;
      });
      if (!result) return catalogError(res, 404, "product_not_found");
      res.json(result);
    } catch (error) {
      if (error instanceof z.ZodError) return catalogError(res, 400, "invalid_payload");
      if (error instanceof CatalogValidationError) return catalogError(res, 422, error.message);
      throw error;
    }
  });
  const upload = raw({ type: ["image/png", "image/jpeg", "image/webp"], limit: "5mb" });
  router.post("/products/:productId/images", ...write, upload, mutate("upload"));
  router.put("/products/:productId/images/:assetId", ...write, upload, mutate("upload"));
  router.put("/products/:productId/gallery", ...write, mutate("gallery"));
  router.put("/products/:productId/collections", ...write, mutate("collections"));
  return router;
}
