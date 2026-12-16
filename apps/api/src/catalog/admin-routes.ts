import { createAssetRouter } from "./assets.js";
import { Router } from "express";
import { createCatalogEditRouter } from "./edit-routes.js";
import { createCatalogCollectionRouter } from "./collection-routes.js";
import mongoose from "mongoose";
import type { AdminAuthConfig } from "../admin/config.js";
import { asyncRoute, isDuplicateKey, objectBody, objectIdText } from "../admin/http-helpers.js";
import { createRequireAuth, createRequireCsrf } from "../admin/middleware.js";
import { catalogError, catalogActor, checkVersion, guardErrors, productTag } from "./audit.js";
import { CatalogImage, CatalogEventModel, CatalogProductModel, CatalogVariantModel } from "./models.js";
import { CatalogValidationError, normalizeSlug, validatePublication } from "./validation.js";

export function createAdminCatalogRouter(config: AdminAuthConfig): Router {
  const router = Router();
  const auth = createRequireAuth(config);
  const csrf = createRequireCsrf();
  router.use(createAssetRouter(config));
  router.use(createCatalogEditRouter(config));
  router.use(createCatalogCollectionRouter(config));

  router.get("/products", auth("catalog:read"), asyncRoute(async (req, res) => {
    const page = Number(req.query.page ?? 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 100000) return catalogError(res, 400, "invalid_page");
    const products = await CatalogProductModel.find({}).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * 25).limit(25).lean();
    res.json({ products, page });
  }));

  router.get("/products/:productId", auth("catalog:read"), asyncRoute(async (req, res) => {
    const id = objectIdText(req.params.productId);
    if (!id) return catalogError(res, 400, "invalid_product_id");
    const session = await mongoose.connection.startSession({ snapshot: true });
    try {
      const product = await CatalogProductModel.findById(id).session(session).lean();
      if (!product) return catalogError(res, 404, "product_not_found");
      const variants = await CatalogVariantModel.find({ productId: id }).session(session).sort({ _id: 1 }).lean();
      res.set("ETag", productTag(product)).json({ product, variants });
    } finally {
      await session.endSession();
    }
  }));

  // Draft creation is transactional: the product is never persisted without its default variant.
  // Publication, image ingestion, variant mutation and archival require their own audited contracts.
  router.post("/products", auth("catalog:manage"), csrf, asyncRoute(async (req, res) => {
    const body = objectBody(req.body);
    const name = typeof body.name === "string" ? body.name.trim() : "";
    const description = typeof body.description === "string" ? body.description.trim() : "";
    const rawSlug = body.slug;
    if (Object.keys(body).some(k => !["name", "description", "slug"].includes(k)) ||
      ("description" in body && typeof body.description !== "string") || !name || name.length > 200 || description.length > 20000 || typeof rawSlug !== "string") {
      return catalogError(res, 400, "invalid_product");
    }
    let slug: string;
    try {
      slug = normalizeSlug(rawSlug);
    } catch (error) {
      if (error instanceof CatalogValidationError) return catalogError(res, 400, error.message);
      throw error;
    }
    try {
      const createdId = await mongoose.connection.transaction(async (session) => {
        const actor = await catalogActor(res, session);
        const [product] = await CatalogProductModel.create([{
          name, description, slug, status: "draft", options: [], images: []
        }], { session });
        if (!product) throw new Error("product_creation_failed");
        const [initial] = await CatalogVariantModel.create([{
          productId: product._id,
          optionKey: "[]",
          optionValues: {},
          sku: null,
          priceMinor: 0,
          active: false
        }], { session });
        await CatalogEventModel.create([{
          ...actor, action: "variant.initialized", entityType: "variant", entityId: initial!._id,
          before: null, after: initial!.toObject({ flattenMaps: true })
        }, {
          ...actor,
          action: "product.created",
          entityType: "product",
          entityId: product._id,
          before: null,
          after: { name, description, slug, status: "draft" }
        }], { session, ordered: true });
        return String(product._id);
      });
      res.status(201).json({ id: createdId, status: "draft" });
    } catch (error) {
      if (isDuplicateKey(error)) return catalogError(res, 409, "catalog_conflict");
      throw error;
    }
  }));

  router.post("/products/:productId/status", auth("catalog:manage"), csrf, asyncRoute(async (req, res) => {
    const id = objectIdText(req.params.productId);
    const body = objectBody(req.body);
    const action = body.action;
    const reason = typeof body.reason === "string" && body.reason.trim().length <= 500
      ? body.reason.trim() : null;
    if (Object.keys(body).some(k => !["action", "reason"].includes(k)) || !id || typeof action !== "string" || ("reason" in body && !reason) || !["publish", "unpublish", "archive", "restore"].includes(String(action))) {
      return catalogError(res, 400, "invalid_status_request");
    }
    const transitions: Record<string, { from: string[]; to: string }> = {
      publish: { from: ["draft"], to: "active" },
      unpublish: { from: ["active"], to: "draft" },
      archive: { from: ["draft", "active"], to: "archived" },
      restore: { from: ["archived"], to: "draft" }
    };
    const transition = transitions[String(action)]!;
    try {
      const result = await mongoose.connection.transaction(async (session) => {
        const actor = await catalogActor(res, session);
        const product = await CatalogProductModel.findById(id).session(session).lean();
        if (!product) return { status: 404, error: "product_not_found" };
        checkVersion(req, product);
        if (!transition.from.includes(product.status)) return { status: 409, error: "invalid_status_transition" };
        if (action === "publish") {
          const ids = product.images.map((image: { assetId: string }) => image.assetId);
          if (ids.some((key: string) => !objectIdText(key)) ||
              await CatalogImage.countDocuments({ productId: id, _id: { $in: ids } }).session(session) !== ids.length) {
            throw new CatalogValidationError("missing_image_asset");
          }
          const variants = await CatalogVariantModel.find({ productId: id, active: true }).session(session).lean();
          validatePublication({
            name: product.name, slug: product.slug,
            images: product.images, primaryImageAssetId: product.primaryImageAssetId,
            options: product.options,
            variants: variants.map((variant: any) => ({
              optionValues: variant.optionValues instanceof Map
                ? Object.fromEntries(variant.optionValues)
                : variant.optionValues,
              sku: variant.sku, priceMinor: variant.priceMinor,
              purchaseLimit: variant.purchaseLimit, active: variant.active,
              imageAssetId: variant.imageAssetId
            }))
          });
        }
        const updated = await CatalogProductModel.updateOne(
          { _id: id, status: product.status, __v: product.__v },
          { $set: { status: transition.to }, $inc: { __v: 1 } },
          { session }
        );
        if (updated.modifiedCount !== 1) return { status: 409, error: "concurrent_catalog_change" };
        await CatalogEventModel.create([{
          ...actor, action: "product." + String(action),
          entityType: "product", entityId: product._id,
          before: { status: product.status }, after: { status: transition.to }, reason
        }], { session });
        return { status: 200, state: transition.to };
      });
      if (result.status !== 200) return catalogError(res, result.status, result.error!);
      res.json({ id, status: result.state });
    } catch (error) {
      if (error instanceof CatalogValidationError) return catalogError(res, 422, error.message);
      if (isDuplicateKey(error)) return catalogError(res, 409, "catalog_conflict");
      throw error;
    }
  }));
  router.use(guardErrors);
  return router;
}
