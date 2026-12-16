import { imageReader } from "./assets.js";
import { validOptionName } from "./validation.js";
import mongoose from "mongoose";
import { Router } from "express";
import { asyncRoute, sendError } from "../admin/http-helpers.js";
import { CatalogCollectionModel, CatalogProductModel, CatalogVariantModel } from "./models.js";

const productProjection = {
  name: 1, description: 1, slug: 1, images: 1, primaryImageAssetId: 1,
  options: 1, collectionIds: 1, collectionPositions: 1
};
const variantProjection = {
  productId: 1, optionValues: 1, priceMinor: 1, purchaseLimit: 1, imageAssetId: 1
};
function escapedRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
// Inventory supplies authoritative variant IDs when the optional filter is enabled.
export type AvailableVariants = () => Promise<mongoose.Types.ObjectId[]>;
export function createPublicCatalogRouter(availableVariants?: AvailableVariants): Router {
  const router = Router();
  router.get("/images/:assetId", imageReader(true));
  router.get("/collections", asyncRoute(async (_req, res) => {
    const collections = await CatalogCollectionModel.find({ status: "active" },
      { name: 1, slug: 1, position: 1 }).sort({ position: 1, _id: 1 }).lean();
    res.json({ collections });
  }));
  router.get("/products", asyncRoute(async (req, res) => {
    const page = Number(req.query.page ?? 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 10000) return sendError(res, 400, "invalid_page");
    const search = req.query.search;
    const collection = req.query.collection;
    const list = (v: unknown) => v === undefined ? [] : Array.isArray(v) ? v : [v];
    const options = list(req.query.option);
    const values = list(req.query.value);
    const available = req.query.available;
    if ((search !== undefined && (typeof search !== "string" || search.includes("\0") || search.length > 100)) ||
      (collection !== undefined && (typeof collection !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(collection))) ||
      options.length !== values.length || options.length > 3 ||
      options.some(o => typeof o !== "string" || !validOptionName(o)) ||
      values.some(v => typeof v !== "string" || !v.trim() || v.includes("\0") || v.length > 100) ||
      (available !== undefined && available !== "true" && available !== "false")) {
      return sendError(res, 400, "invalid_catalog_filter");
    }
    if (available !== undefined && !availableVariants) return sendError(res, 400, "availability_not_supported");
    const filter: Record<string, unknown> = { status: "active" };
    if (typeof search === "string" && search.trim()) {
      filter.name = { $regex: escapedRegex(search.trim()), $options: "i" };
    }
    // Collection visibility, membership and offers must come from one catalog snapshot.
    await mongoose.connection.getClient().withSession({ snapshot: true }, async session => {
      let collectionId: mongoose.Types.ObjectId | undefined;
      if (typeof collection === "string") {
        const found = await CatalogCollectionModel.findOne({ slug: collection, status: "active" }, { _id: 1 }).session(session).lean();
        if (!found) { res.json({ products: [], page }); return; }
        collectionId = found._id;
        filter.collectionIds = collectionId;
      }
      const match: Record<string, unknown> = { active: true };
      if (available !== undefined && availableVariants) {
        match._id = { [available === "true" ? "$in" : "$nin"]: await availableVariants() };
      }
      if (options.length) match.$and = options.map((name, i) => ({
        ["optionValues." + name]: { $regex: "\\A" + escapedRegex(values[i].trim()) + "\\z", $options: "i" }
      }));
      const sort: Record<string, 1> = collectionId ? { ["collectionPositions." + String(collectionId)]: 1, _id: 1 } : { _id: 1 };
      // Apply all predicates to a single offer before pagination. Keep all active siblings for selection.
      const products = await CatalogProductModel.aggregate([
        { $match: filter },
        { $sort: sort },
        { $project: productProjection },
        { $lookup: {
          from: CatalogVariantModel.collection.name, localField: "_id", foreignField: "productId",
          pipeline: [{ $match: match }, { $limit: 1 }, { $project: { _id: 1 } }], as: "eligible"
        } },
        { $match: { "eligible.0": { $exists: true } } },
        { $skip: (page - 1) * 20 }, { $limit: 20 }, { $unset: "eligible" },
        { $lookup: {
          from: CatalogVariantModel.collection.name, localField: "_id", foreignField: "productId",
          pipeline: [{ $match: { active: true } }, { $project: variantProjection }], as: "variants"
        } }
      ]).session(session);
      // Only expose active collection identifiers; archived collections must not leak into public results.
      const allCollectionIds = products.flatMap((p: { collectionIds?: mongoose.Types.ObjectId[] }) => p.collectionIds ?? []);
      const activeCollections = await CatalogCollectionModel.find({
        _id: { $in: allCollectionIds }, status: "active"
      }, { _id: 1 }).session(session).lean();
      const activeIds = new Set(activeCollections.map((c: { _id: unknown }) => String(c._id)));
      res.json({ products: products.map((product: any) => ({
        ...product,
        collectionIds: (product.collectionIds ?? []).filter((id: unknown) => activeIds.has(String(id))),
        collectionPositions: Object.fromEntries(
          Object.entries(product.collectionPositions ?? {}).filter(([id]) => activeIds.has(id))
        ),
        options: (product.options ?? []).map((o: { name: string; values: string[] }) => ({
          name: o.name,
          values: o.values.filter(value => product.variants.some((v: any) =>
            v.optionValues?.[o.name]?.toLowerCase() === value.toLowerCase()))
        })),
        variants: product.variants.map((v: any) => ({ ...v, imageAssetId: v.imageAssetId ?? product.primaryImageAssetId }))
      })), page });
    });
  }));
  return router;
}
