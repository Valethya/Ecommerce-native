import { Router } from "express";
import mongoose from "mongoose";
import type { AdminAuthConfig } from "../admin/config.js";
import { asyncRoute, isDuplicateKey, objectBody, objectIdText } from "../admin/http-helpers.js";
import { createRequireAuth, createRequireCsrf } from "../admin/middleware.js";
import { catalogError, catalogActor, checkVersion } from "./audit.js";
import { CatalogEventModel, CatalogProductModel, CatalogVariantModel } from "./models.js";
import { CatalogValidationError, normalizeSku, normalizeSlug, optionCombinationKey, validateOptions, validatePublication } from "./validation.js";

type Change = Record<string, string | number | boolean | null>;
class CatalogConflict extends Error {}
function plainOptions(value: unknown): Record<string, string> {
  if (value instanceof Map) return Object.fromEntries(value);
  return (value ?? {}) as Record<string, string>;
}
async function assertPublishable(product: any, session: mongoose.ClientSession): Promise<void> {
  if (product.status !== "active") return;
  const variants = await CatalogVariantModel.find({ productId: product._id, active: true }).session(session).lean();
  validatePublication({
    name: product.name, slug: product.slug, images: product.images,
    primaryImageAssetId: product.primaryImageAssetId, options: product.options,
    variants: variants.map((v: any) => ({
      optionValues: plainOptions(v.optionValues), sku: v.sku, priceMinor: v.priceMinor,
      purchaseLimit: v.purchaseLimit, active: v.active, imageAssetId: v.imageAssetId
    }))
  });
}

export function createCatalogEditRouter(config: AdminAuthConfig): Router {
  const router = Router();
  const protect = createRequireAuth(config);
  const csrf = createRequireCsrf();

  router.patch("/products/:productId", protect("catalog:manage"), csrf, asyncRoute(async (req, res) => {
    const id = objectIdText(req.params.productId);
    const body = objectBody(req.body);
    if (!id || !Object.keys(body).length || Object.keys(body).some(k => !["name", "description", "slug", "purchaseLimit"].includes(k))) {
      return catalogError(res, 400, "invalid_product_patch");
    }
    const changes: Change = {};
    const limit = body.purchaseLimit;
    if ("purchaseLimit" in body && (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1)) {
      return catalogError(res, 400, "invalid_purchase_limit");
    }
    if ("name" in body) {
      if (typeof body.name !== "string" || !body.name.trim() || body.name.trim().length > 200) return catalogError(res, 400, "invalid_name");
      changes.name = body.name.trim();
    }
    if ("description" in body) {
      if (typeof body.description !== "string" || body.description.length > 20000) return catalogError(res, 400, "invalid_description");
      changes.description = body.description.trim();
    }
    try {
      if ("slug" in body) {
        if (typeof body.slug !== "string") return catalogError(res, 400, "invalid_slug");
        changes.slug = normalizeSlug(body.slug);
      }
      const result = await mongoose.connection.transaction(async session => {
        const actor = await catalogActor(res, session);
        const product = await CatalogProductModel.findById(id).session(session).lean();
        if (!product) return null;
        checkVersion(req, product);
        const before: Change = {};
        for (const key of Object.keys(changes)) before[key] = product[key];
        const next = { ...product, ...changes };
        if (typeof limit === "number") {
          const filter = { productId: id, purchaseLimit: { $ne: limit } };
          const affected = await CatalogVariantModel.find(filter).session(session).lean();
          if (affected.length) {
            await CatalogVariantModel.updateMany(filter, { $set: { purchaseLimit: limit }, $inc: { __v: 1 } }, { session });
            await CatalogEventModel.insertMany(affected.map(v => ({
              ...actor, action: "variant.updated", entityType: "variant", entityId: v._id,
              before: { purchaseLimit: v.purchaseLimit }, after: { purchaseLimit: limit }
            })), { session });
          }
        }
        await assertPublishable(next, session);
        const updated = await CatalogProductModel.updateOne(
          { _id: id, __v: product.__v },
          { $set: changes, $inc: { __v: 1 } }, { session }
        );
        if (updated.modifiedCount !== 1) throw new CatalogConflict();
        if (Object.keys(changes).length) await CatalogEventModel.create([{
          ...actor, action: "product.updated", entityType: "product",
          entityId: product._id, before, after: changes
        }], { session });
        return { id, version: product.__v + 1 };
      });
      if (!result) return catalogError(res, 404, "product_not_found");
      res.json(result);
    } catch (error) {
      if (error instanceof CatalogValidationError) return catalogError(res, 422, error.message);
      if (error instanceof CatalogConflict || isDuplicateKey(error) || (error instanceof Error && error.name === "MongoServerError" && /WriteConflict/.test(error.message))) return catalogError(res, 409, "catalog_conflict");
      throw error;
    }
  }));

  router.patch("/products/:productId/variants/:variantId", protect("catalog:manage"), csrf, asyncRoute(async (req, res) => {
    const productId = objectIdText(req.params.productId);
    const variantId = objectIdText(req.params.variantId);
    const body = objectBody(req.body);
    if (!productId || !variantId || !Object.keys(body).length ||
      Object.keys(body).some(k => !["sku", "priceMinor", "purchaseLimit", "active", "imageAssetId"].includes(k))) {
      return catalogError(res, 400, "invalid_variant_patch");
    }
    const changes: Change = {};
    try {
      if ("sku" in body) {
        if (body.sku !== null && typeof body.sku !== "string") return catalogError(res, 400, "invalid_sku");
        changes.sku = normalizeSku(body.sku as string | null);
      }
      if ("priceMinor" in body) {
        if (!Number.isSafeInteger(body.priceMinor) || (body.priceMinor as number) < 0) return catalogError(res, 400, "invalid_price");
        changes.priceMinor = body.priceMinor as number;
      }
      if ("purchaseLimit" in body) {
        if (!Number.isSafeInteger(body.purchaseLimit) || (body.purchaseLimit as number) < 1) return catalogError(res, 400, "invalid_purchase_limit");
        changes.purchaseLimit = body.purchaseLimit as number;
      }
      if ("active" in body) {
        if (typeof body.active !== "boolean") return catalogError(res, 400, "invalid_active");
        changes.active = body.active;
      }
      if ("imageAssetId" in body) {
        if (body.imageAssetId !== null && (typeof body.imageAssetId !== "string" || !body.imageAssetId.trim() || body.imageAssetId.length > 200)) return catalogError(res, 400, "invalid_image");
        changes.imageAssetId = body.imageAssetId as string | null;
      }
      const result = await mongoose.connection.transaction(async session => {
        const actor = await catalogActor(res, session);
        const product = await CatalogProductModel.findById(productId).session(session).lean();
        if (!product) return null;
        checkVersion(req, product);
        const variant = await CatalogVariantModel.findOne({ _id: variantId, productId }).session(session).lean();
        if (!variant) return null;
        const before: Change = {};
        for (const key of Object.keys(changes)) before[key] = variant[key];
        if (changes.imageAssetId && !product.images.some((image: { assetId: string }) => image.assetId === changes.imageAssetId)) {
          throw new CatalogValidationError("invalid_variant_image");
        }
        const next = { ...variant, ...changes };
        if (next.active) {
          optionCombinationKey(product.options, plainOptions(variant.optionValues));
          if (!variant.active && await CatalogVariantModel.countDocuments({ productId, active: true }).session(session) >= 100) {
            throw new CatalogValidationError("too_many_active_variants");
          }
        }
        if (product.status === "active" && next.active && next.priceMinor <= 0) {
          throw new CatalogValidationError("active_variant_requires_positive_price");
        }
        const bumped = await CatalogProductModel.updateOne(
          { _id: productId, __v: product.__v }, { $inc: { __v: 1 } }, { session }
        );
        if (bumped.modifiedCount !== 1) throw new CatalogConflict();
        const updated = await CatalogVariantModel.updateOne(
          { _id: variantId, productId, __v: variant.__v },
          { $set: changes, $inc: { __v: 1 } }, { session }
        );
        if (updated.modifiedCount !== 1) throw new CatalogConflict();
        if (product.status === "active" && changes.active === false &&
            !await CatalogVariantModel.exists({ productId, active: true }).session(session)) {
          await CatalogProductModel.updateOne({ _id: productId }, { $set: { status: "draft" } }, { session });
          await CatalogEventModel.create([{
            ...actor, action: "product.unpublish", entityType: "product", entityId: product._id,
            before: { status: "active" }, after: { status: "draft" }, reason: "last_variant_disabled"
          }], { session });
        } else {
          await assertPublishable(product, session);
        }
        await CatalogEventModel.create([{
          ...actor, action: "variant.updated", entityType: "variant", entityId: variant._id,
          before, after: changes
        }], { session });
        return { id: variantId, version: variant.__v + 1 };
      });
      if (!result) return catalogError(res, 404, "variant_not_found");
      res.json(result);
    } catch (error) {
      if (error instanceof CatalogValidationError) return catalogError(res, 422, error.message);
      if (error instanceof CatalogConflict || isDuplicateKey(error) || (error instanceof Error && /WriteConflict/.test(error.message))) return catalogError(res, 409, "catalog_conflict");
      throw error;
    }
  }));

  router.post("/products/:productId/variants", protect("catalog:manage"), csrf, asyncRoute(async (req, res) => {
    const productId = objectIdText(req.params.productId);
    const body = objectBody(req.body);
    if (!productId || Object.keys(body).some(k => !["optionValues", "sku", "priceMinor", "purchaseLimit", "active", "imageAssetId"].includes(k)) ||
      !body.optionValues || typeof body.optionValues !== "object" || Array.isArray(body.optionValues) ||
      !Number.isSafeInteger(body.priceMinor) || (body.priceMinor as number) < 0 ||
      (body.active !== undefined && typeof body.active !== "boolean") ||
      (body.purchaseLimit !== undefined && (!Number.isSafeInteger(body.purchaseLimit) || (body.purchaseLimit as number) < 1)) ||
      (body.sku !== undefined && body.sku !== null && typeof body.sku !== "string") ||
      (body.imageAssetId !== undefined && body.imageAssetId !== null && typeof body.imageAssetId !== "string")) {
      return catalogError(res, 400, "invalid_variant");
    }
    try {
      const sku = normalizeSku(body.sku as string | null | undefined);
      const result = await mongoose.connection.transaction(async session => {
        const actor = await catalogActor(res, session);
        const product = await CatalogProductModel.findById(productId).session(session).lean();
        if (!product) return null;
        checkVersion(req, product);
        const optionValues = body.optionValues as Record<string, string>;
        if (Object.values(optionValues).some(v => typeof v !== "string")) throw new CatalogValidationError("invalid_option_value");
        const optionKey = optionCombinationKey(product.options, optionValues);
        const priceMinor = body.priceMinor as number;
        const active = body.active === true;
        const purchaseLimit = (body.purchaseLimit as number | undefined) ?? 50;
        const imageAssetId = (body.imageAssetId as string | null | undefined) ?? null;
        if (imageAssetId !== null && !product.images.some((i: { assetId: string }) => i.assetId === imageAssetId)) {
          throw new CatalogValidationError("invalid_variant_image");
        }
        if (product.status === "active" && active && priceMinor <= 0) {
          throw new CatalogValidationError("active_variant_requires_positive_price");
        }
        const existingCount = await CatalogVariantModel.countDocuments({ productId, active: true }).session(session);
        if (existingCount >= 100 && active) throw new CatalogValidationError("too_many_active_variants");
        const bumped = await CatalogProductModel.updateOne(
          { _id: productId, __v: product.__v }, { $inc: { __v: 1 } }, { session }
        );
        if (bumped.modifiedCount !== 1) throw new CatalogConflict();
        const [variant] = await CatalogVariantModel.create([{
          productId, optionKey, optionValues, sku, priceMinor, purchaseLimit, active, imageAssetId
        }], { session });
        if (!variant) throw new Error("variant_creation_failed");
        await assertPublishable(product, session);
        await CatalogEventModel.create([{
          ...actor, action: "variant.created", entityType: "variant", entityId: variant._id,
          before: null, after: { optionKey, optionValues, sku, priceMinor, purchaseLimit, active, imageAssetId }
        }], { session });
        return String(variant._id);
      });
      if (!result) return catalogError(res, 404, "product_not_found");
      res.status(201).json({ id: result });
    } catch (error) {
      if (error instanceof CatalogValidationError) return catalogError(res, 422, error.message);
      if (error instanceof CatalogConflict || isDuplicateKey(error) || (error instanceof Error && /WriteConflict/.test(error.message))) return catalogError(res, 409, "catalog_conflict");
      throw error;
    }
  }));

  router.patch("/products/:productId/options", protect("catalog:manage"), csrf, asyncRoute(async (req, res) => {
    const productId = objectIdText(req.params.productId);
    const body = objectBody(req.body);
    if (!productId || Object.keys(body).some(k => !["options", "seed"].includes(k)) || !Array.isArray(body.options)) {
      return catalogError(res, 400, "invalid_options");
    }
    const options = body.options as { name: string; values: string[] }[];
    if (options.some(o => !o || Object.keys(o).some(k => !["name", "values"].includes(k)) || typeof o.name !== "string" || !Array.isArray(o.values) || o.values.some(v => typeof v !== "string"))) {
      return catalogError(res, 400, "invalid_options");
    }
    try {
      validateOptions(options);
      const result = await mongoose.connection.transaction(async session => {
        const actor = await catalogActor(res, session);
        const product = await CatalogProductModel.findById(productId).session(session).lean();
        if (!product) return null;
        checkVersion(req, product, "seed" in body);
        const variants = await CatalogVariantModel.find({ productId, active: true }).session(session).lean();
        // Explicit draft conversion retires old offers without repurposing their identities.
        if ("seed" in body) {
          if (product.status !== "draft" || !body.seed || typeof body.seed !== "object" || Array.isArray(body.seed) ||
              Object.values(body.seed).some(v => typeof v !== "string")) throw new CatalogValidationError("invalid_seed");
          const optionKey = optionCombinationKey(options, body.seed as Record<string, string>);
          const existing = await CatalogVariantModel.findOne({ productId, optionKey }).session(session);
          if (!existing) {
            const [seed] = await CatalogVariantModel.create([{
              productId, optionKey, optionValues: body.seed, priceMinor: 0, active: false
            }], { session });
            await CatalogEventModel.create([{
              ...actor, action: "variant.created", entityType: "variant", entityId: seed!._id,
              after: seed!.toObject({ flattenMaps: true })
            }], { session });
          } else {
            optionCombinationKey(options, plainOptions(existing.optionValues));
          }
          await CatalogVariantModel.updateMany({ productId, active: true },
            { $set: { active: false }, $inc: { __v: 1 } }, { session });
          if (variants.length) await CatalogEventModel.insertMany(variants.map(v => ({
            ...actor, action: "variant.updated", entityType: "variant", entityId: v._id,
            before: { active: true }, after: { active: false }
          })), { session });
        } else {
          if (JSON.stringify(options.map(o => o.name).sort()) !==
              JSON.stringify(product.options.map((o: { name: string }) => o.name).sort())) {
            throw new CatalogValidationError("option_transition_requires_seed");
          }
          for (const variant of variants) optionCombinationKey(options, plainOptions(variant.optionValues));
        }
        const updated = await CatalogProductModel.updateOne(
          { _id: productId, __v: product.__v },
          { $set: { options }, $inc: { __v: 1 } }, { session }
        );
        if (updated.modifiedCount !== 1) throw new CatalogConflict();
        await CatalogEventModel.create([{
          ...actor, action: "product.options_updated", entityType: "product",
          entityId: product._id, before: { options: product.options }, after: { options }
        }], { session });
        return { id: productId };
      });
      if (!result) return catalogError(res, 404, "product_not_found");
      res.json(result);
    } catch (error) {
      if (error instanceof CatalogValidationError) return catalogError(res, 422, error.message);
      if (error instanceof CatalogConflict || isDuplicateKey(error) || (error instanceof Error && /WriteConflict/.test(error.message))) return catalogError(res, 409, "catalog_conflict");
      throw error;
    }
  }));
  return router;
}
