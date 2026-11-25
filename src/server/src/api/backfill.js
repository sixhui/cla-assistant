// SPDX-FileCopyrightText: 2026 CLA-assistant contributors
//
// SPDX-License-Identifier: Apache-2.0

// Backfill of contributors who already signed the CLA outside of this
// instance ("import existing users" on the signature data page).
//
// Records are created through the regular signing service (cla.sign), so a
// backfilled signature is stored exactly like one created by the original
// upload API: current CLA version, origin "upload|<admin>", no PDF and no
// notification email. The only GitHub communication is resolving usernames
// to canonical logins and user ids, which the pull request validation
// relies on.

const mongoose = require("mongoose")
const config = require("../config")
const cla = require("../services/cla")
const claApi = require("./cla")
const logger = require("../services/logger")
const {
    requireAdmin, badRequest, rowError, summarize, mapLimit, getLinkedItem,
    ownerOf, getGistInfo, lookupUser, parseCustomFields
} = require("../services/signatureBulk")

const PREVIEW_LIMIT = 1000
const COMMIT_LIMIT = 200
const LOOKUP_CONCURRENCY = 8
const COMMIT_CONCURRENCY = 4
const CUSTOM_FIELD_LIMIT = 30
const CUSTOM_VALUE_LIMIT = 500
// GitHub logins: alphanumeric characters or single hyphens, max 39 characters
const LOGIN_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9]|-(?=[a-zA-Z0-9])){0,38}$/

function rowUser(raw) {
    return raw && typeof raw.user === "string" ? raw.user.trim() : ""
}

function parseRow(raw, index) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw rowError("invalid", "Row is not an object")
    }
    const user = rowUser(raw).replace(/^@/, "")
    if (!user) {
        throw rowError("invalid", "Missing GitHub username")
    }
    if (!LOGIN_PATTERN.test(user)) {
        throw rowError("invalid", "Not a valid GitHub username")
    }

    let createdAt
    if (raw.created_at !== undefined && raw.created_at !== null && raw.created_at !== "") {
        // an ISO string; a date without a time is expected to be UTC midnight
        const time = typeof raw.created_at === "string" ? Date.parse(raw.created_at) : NaN
        if (isNaN(time)) {
            throw rowError("invalid", "Unsupported date format")
        }
        if (time > Date.now() + 24 * 60 * 60 * 1000) {
            throw rowError("invalid", "Date is in the future")
        }
        createdAt = new Date(time)
    }

    let customFields
    if (raw.custom_fields !== undefined && raw.custom_fields !== null) {
        const fields = raw.custom_fields
        if (typeof fields !== "object" || Array.isArray(fields)) {
            throw rowError("invalid", "custom_fields must be an object")
        }
        const keys = Object.keys(fields)
        if (keys.length > CUSTOM_FIELD_LIMIT) {
            throw rowError("invalid", "Too many custom fields")
        }
        const clean = {}
        keys.forEach((key) => {
            const value = fields[key]
            if (typeof value !== "string" && typeof value !== "number") {
                throw rowError("invalid", "Custom field values must be strings")
            }
            clean[String(key)] = String(value).slice(0, CUSTOM_VALUE_LIMIT)
        })
        customFields = JSON.stringify(clean)
    }
    return { index: index, user: user, createdAt: createdAt, customFields: customFields }
}

// parse a row for the per-row reports: either the row or a failed result
function parseRowSafe(raw, index) {
    try {
        return { row: parseRow(raw, index) }
    } catch (error) {
        return { failed: { index: index, user: rowUser(raw), status: "invalid", reason: error.message } }
    }
}

function getRows(req, limit) {
    const rows = req.args.rows
    if (!Array.isArray(rows) || rows.length === 0) {
        throw badRequest("rows must be a non-empty array")
    }
    if (rows.length > limit) {
        throw badRequest("Too many rows in one request, at most " + limit + " are allowed")
    }
    return rows
}

function gistUnavailable(error) {
    logger.warn("backfill: could not read the CLA gist: " + (error && (error.message || error)))
    const err = new Error("Could not read the CLA from GitHub, please try again later")
    err.status = 502
    return err
}

// resolve the GitHub user for the per-row reports: either the user or a
// failed result
async function lookupSafe(user, owner) {
    try {
        return { ghUser: await lookupUser(user, owner) }
    } catch (error) {
        const unknown = error.rowCode === "unknown_user"
        if (!unknown) {
            logger.warn("backfill: GitHub lookup failed for " + user + ": " + (error && (error.message || error)))
        }
        return {
            failed: {
                user: user,
                status: unknown ? "unknown_user" : "error",
                reason: unknown ? "No such GitHub user" : "GitHub lookup failed, please retry"
            }
        }
    }
}

// the duplicate check of cla.sign: is a signature of the given CLA version
// valid for the user right now
async function hasSignature(user, userId, item, version) {
    const signature = await cla._getLastSignatureOnMultiDates(
        user, userId, item.repoId, item.orgId, item.sharedGist, item.gist, version, [new Date()]
    )
    return !!signature
}

// one validation of all open pull requests of the repository after an import
function triggerRecheck(item, user) {
    const req = {
        args: { gist: item.gist, token: item.token || config.server.github.token },
        user: user
    }
    let validation
    if (item.sharedGist) {
        validation = claApi.validateSharedGistItems(req)
    } else if (item.org) {
        req.args.org = item.org
        validation = claApi.validateOrgPullRequests(req, item)
    } else {
        req.args.repo = item.repo
        req.args.owner = item.owner
        validation = claApi.validateAllPullRequests(req, item)
    }
    Promise.resolve(validation).catch((error) => {
        logger.error("backfill: revalidation of pull requests failed: " + (error && (error.message || error)))
    })
}

class BackfillApi {
    // repository, current CLA version and its custom fields for the dialog
    async context(req) {
        requireAdmin(req)
        const item = await getLinkedItem(req)

        const CLA = mongoose.model("CLA")
        const stored = await CLA.find({ repoId: String(item.repoId) }, { custom_fields: 1 }).lean()
        const knownKeys = new Set()
        stored.forEach((signature) => {
            Object.keys(parseCustomFields(signature.custom_fields)).forEach((key) => knownKeys.add(key))
        })

        const result = {
            repoId: String(item.repoId),
            owner: item.owner,
            repo: item.repo,
            version: null,
            customFields: [],
            knownKeys: Array.from(knownKeys).sort(),
            warning: null
        }
        try {
            const info = await getGistInfo(item)
            result.version = info.version
            result.customFields = info.customFields
        } catch (error) {
            logger.warn("backfill context: could not read the CLA gist: " + (error && (error.message || error)))
            result.warning = "Could not read the CLA from GitHub. Importing needs it, please try again later."
        }
        return result
    }

    // validate every row without writing anything
    async preview(req) {
        requireAdmin(req)
        const item = await getLinkedItem(req)
        const rows = getRows(req, PREVIEW_LIMIT)
        const owner = ownerOf(item)

        let version
        try {
            version = (await getGistInfo(item)).version
        } catch (error) {
            throw gistUnavailable(error)
        }

        const results = await mapLimit(rows, LOOKUP_CONCURRENCY, async (raw, index) => {
            const parsed = parseRowSafe(raw, index)
            if (parsed.failed) {
                return parsed.failed
            }
            const row = parsed.row
            // check by the given login first, so that users who are already
            // in the database need no GitHub call
            if (await hasSignature(row.user, undefined, item, version)) {
                return { index: index, user: row.user, status: "exists", reason: "Already signed the current CLA version" }
            }
            const looked = await lookupSafe(row.user, owner)
            if (looked.failed) {
                return Object.assign({ index: index }, looked.failed)
            }
            const ghUser = looked.ghUser
            if (await hasSignature(ghUser.login, ghUser.id, item, version)) {
                return { index: index, user: ghUser.login, status: "exists", reason: "Already signed the current CLA version" }
            }
            return { index: index, user: row.user, status: "ok", login: ghUser.login, userId: String(ghUser.id) }
        })
        return { version: version, results: results, summary: summarize(results) }
    }

    // create a signature for every importable row and report each outcome
    async commit(req) {
        requireAdmin(req)
        const item = await getLinkedItem(req)
        const rows = getRows(req, COMMIT_LIMIT)
        const owner = ownerOf(item)
        const origin = "upload|" + req.user.login

        const results = await mapLimit(rows, COMMIT_CONCURRENCY, async (raw, index) => {
            const parsed = parseRowSafe(raw, index)
            if (parsed.failed) {
                return parsed.failed
            }
            const row = parsed.row
            const looked = await lookupSafe(row.user, owner)
            if (looked.failed) {
                return Object.assign({ index: index }, looked.failed)
            }
            const ghUser = looked.ghUser
            try {
                await cla.sign({
                    repo: item.repo,
                    owner: owner,
                    user: ghUser.login,
                    userId: ghUser.id,
                    origin: origin,
                    created_at: row.createdAt,
                    custom_fields: row.customFields
                }, item)
            } catch (error) {
                const message = error && error.message ? String(error.message) : ""
                if (error && error.code === 200 && /already signed/i.test(message)) {
                    return { index: index, user: ghUser.login, status: "exists", reason: "Already signed" }
                }
                logger.error("backfill: could not create the signature of " + ghUser.login + ": " + (error && (error.stack || error)))
                return { index: index, user: row.user, status: "error", reason: "Could not create the signature" }
            }
            return { index: index, user: ghUser.login, status: "created" }
        })

        return { results: results, summary: summarize(results) }
    }

    // validate all open pull requests of the repository once, after an
    // import finished (instead of once per imported user)
    async recheck(req) {
        requireAdmin(req)
        const item = await getLinkedItem(req)
        triggerRecheck(item, req.user)
        return { triggered: true }
    }
}

module.exports = new BackfillApi()
