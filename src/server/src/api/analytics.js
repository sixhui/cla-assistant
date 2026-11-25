// SPDX-FileCopyrightText: 2026 CLA-assistant contributors
//
// SPDX-License-Identifier: Apache-2.0

// Read-only analytics API for the signature data page. All data comes from
// the local MongoDB (no GitHub communication). Access is limited to the
// configured admin allowlist (see config.api_access.authenticated).

const logger = require("../services/logger")

const mongoose = require("mongoose")

// Silently upgraded records are not signatures of their own: they only carry
// an existing signer over to a new minor version of the CLA.
const UPGRADED = /^upgrade/

function requireAdmin(req) {
    const adminUsers = config.server.github.admin_users || []
    if (!req.user || (adminUsers.length > 0 && adminUsers.indexOf(req.user.login) < 0)) {
        const err = new Error("Forbidden")
        err.status = 403
        throw err
    }
}

function parseCustomFields(raw) {
    if (!raw) {
        return {}
    }
    try {
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed === "object" ? parsed : {}
    } catch (e) {
        return {}
    }
}

function escapeRegex(input) {
    // escape without regex literals (keeps the file shell-transport safe)
    return String(input).replace(/[-[\]{}()*+?.,\\^$|#\s]/g, "\\$&")
}

class AnalyticsApi {
    async summary(req) {
        requireAdmin(req)
        const CLA = mongoose.model("CLA")
        const Repo = mongoose.model("Repo")
        const signed = { origin: { $not: UPGRADED } }
        const [totalSignatures, uniqueSigners, repoCount, latest] = await Promise.all([
            CLA.countDocuments(signed),
            CLA.distinct("userId", signed),
            Repo.countDocuments({}),
            CLA.findOne(signed, { created_at: 1 }).sort({ created_at: -1 })
        ])
        return {
            totalSignatures,
            uniqueSigners: uniqueSigners.length,
            linkedRepositories: repoCount,
            latestSignatureAt: latest ? latest.created_at : null
        }
    }

    async repositories(req) {
        requireAdmin(req)
        const Repo = mongoose.model("Repo")
        const CLA = mongoose.model("CLA")
        const repos = await Repo.find({}, { owner: 1, repo: 1, repoId: 1 }).lean()
        const versions = await CLA.distinct("gist_version")
        return { repos, versions }
    }

    async trends(req) {
        requireAdmin(req)
        const CLA = mongoose.model("CLA")
        const days = Math.min(Math.max(parseInt(req.args.days, 10) || 30, 7), 365)
        const from = new Date(Date.now() - days * 24 * 60 * 60 * 1000)
        const match = { created_at: { $gte: from }, origin: { $not: UPGRADED } }
        if (req.args.repoId) {
            match.repoId = String(req.args.repoId)
        }
        const daily = await CLA.aggregate([
            { $match: match },
            {
                $group: {
                    _id: { $dateToString: { format: "%Y-%m-%d", date: "$created_at" } },
                    count: { $sum: 1 },
                    signers: { $addToSet: "$userId" }
                }
            },
            { $project: { count: 1, uniqueSigners: { $size: "$signers" } } },
            { $sort: { _id: 1 } }
        ])
        return { days, daily }
    }

    async signers(req) {
        requireAdmin(req)
        const CLA = mongoose.model("CLA")
        const page = Math.max(parseInt(req.args.page, 10) || 1, 1)
        const pageSize = Math.min(Math.max(parseInt(req.args.pageSize, 10) || 20, 1), 200)

        const query = {}
        if (req.args.repoId) {
            query.repoId = String(req.args.repoId)
        }
        if (req.args.version) {
            query.gist_version = String(req.args.version)
        }
        if (req.args.source === "imported") {
            // signatures created by importing existing users
            query.origin = /^upload/
        } else if (req.args.source === "upgrade") {
            // records created by the silent upgrade to a new CLA version
            query.origin = UPGRADED
        } else if (req.args.source === "online") {
            query.origin = { $not: /^(upload|upgrade)/ }
        }
        if (req.args.user) {
            query.user = { $regex: escapeRegex(req.args.user), $options: "i" }
        }
        if (req.args.from || req.args.to) {
            query.created_at = {}
            if (req.args.from) {
                query.created_at.$gte = new Date(req.args.from)
            }
            if (req.args.to) {
                query.created_at.$lte = new Date(req.args.to + "T23:59:59.999Z")
            }
        }

        const [total, records] = await Promise.all([
            CLA.countDocuments(query),
            // exclude the heavy pdf blob from the listing
            CLA.find(query, { pdf: 0 })
                .sort({ created_at: -1 })
                .skip((page - 1) * pageSize)
                .limit(pageSize)
                .lean()
        ])

        // a follow-up existence check tells which of the current page
        // records carry a pdf (backfilled signatures have none) without
        // loading the blob - MongoDB does not allow computed projections
        // mixed into an exclusion projection
        const pageIds = records.map((r) => r._id)
        const withPdf = pageIds.length
            ? await CLA.find({ _id: { $in: pageIds }, pdf: { $exists: true, $ne: null } }, { _id: 1 }).lean()
            : []
        const pdfIds = new Set(withPdf.map((d) => String(d._id)))

        // An upgraded record has no pdf of its own. Point to the newest
        // signed document of the same user for the same CLA, in the order
        // the records were created.
        const signedDocument = {}
        const upgraded = records.filter((r) => UPGRADED.test(r.origin || "") && r.userId != null)
        if (upgraded.length) {
            const older = await CLA.find({
                userId: { $in: upgraded.map((r) => r.userId) },
                gist_url: { $in: upgraded.map((r) => r.gist_url) },
                pdf: { $exists: true, $ne: null }
            }, { userId: 1, gist_url: 1, repoId: 1 }).sort({ _id: 1 }).lean()
            upgraded.forEach((r) => {
                const found = older.filter((s) => String(s.userId) === String(r.userId) &&
                    s.gist_url === r.gist_url && String(s._id) !== String(r._id))
                const newest = found[found.length - 1]
                if (newest) {
                    signedDocument[String(r._id)] = {
                        signatureId: String(newest._id),
                        repoId: newest.repoId == null ? null : String(newest.repoId)
                    }
                }
            })
        }

        return {
            total,
            page,
            pageSize,
            records: records.map((r) => ({
                signatureId: String(r._id),
                user: r.user,
                userId: r.userId,
                owner: r.owner,
                repo: r.repo,
                repoId: r.repoId,
                version: r.gist_version,
                signedAt: r.created_at,
                revokedAt: r.revoked_at || null,
                origin: r.origin || "",
                hasPdf: pdfIds.has(String(r._id)),
                signedDocument: signedDocument[String(r._id)] || null,
                fields: parseCustomFields(r.custom_fields)
            }))
        }
    }
}

module.exports = new AnalyticsApi()
