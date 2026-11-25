// SPDX-FileCopyrightText: 2026 CLA-assistant contributors
//
// SPDX-License-Identifier: Apache-2.0

// Shared by the APIs that create signature records in bulk for the
// signature data page: the import of existing signers (api/backfill.js)
// and the silent upgrade to the current CLA version (api/upgrade.js).

const mongoose = require("mongoose")
const config = require("../config")
const cla = require("./cla")
const github = require("./github")
const logger = require("./logger")

const LOOKUP_TTL_MS = 60 * 60 * 1000
const LOOKUP_CACHE_LIMIT = 20000

// lower-cased login -> { login, id, at }
const lookupCache = new Map()

function requireAdmin(req) {
    const adminUsers = config.server.github.admin_users || []
    if (!req.user || (adminUsers.length > 0 && adminUsers.indexOf(req.user.login) < 0)) {
        const err = new Error("Forbidden")
        err.status = 403
        throw err
    }
}

function badRequest(message) {
    const err = new Error(message)
    err.status = 400
    return err
}

function rowError(code, message) {
    const err = new Error(message)
    err.rowCode = code
    return err
}

function summarize(results) {
    const summary = { total: results.length }
    results.forEach((result) => {
        summary[result.status] = (summary[result.status] || 0) + 1
    })
    return summary
}

// run task for every item, at most limit at a time; results keep the order
async function mapLimit(items, limit, task) {
    const results = new Array(items.length)
    let next = 0
    const worker = async () => {
        while (next < items.length) {
            const index = next
            next += 1
            results[index] = await task(items[index], index)
        }
    }
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
    return results
}

async function getLinkedItem(req) {
    const repoId = String(req.args.repoId || "").trim()
    if (!repoId) {
        throw badRequest("repoId is required")
    }
    // the page identifies repositories by the id stored locally, so the
    // linked item can be read from the database without asking GitHub
    const Repo = mongoose.model("Repo")
    const item = await Repo.findOne({ repoId: repoId })
    if (!item || !item.gist) {
        throw badRequest("The repository is not linked with a CLA")
    }
    return item
}

function ownerOf(item) {
    return item.owner || item.org
}

// current version and custom field definitions of the linked CLA
async function getGistInfo(item) {
    const gist = await cla.getGist({ gist: item.gist, token: item.token, owner: ownerOf(item) })
    const version = gist && gist.history && gist.history[0] ? gist.history[0].version : null
    const customFields = []
    const metaFile = gist && gist.files ? gist.files.metadata : null
    if (metaFile && metaFile.content) {
        try {
            const meta = JSON.parse(metaFile.content)
            Object.keys(meta || {}).forEach((key) => {
                const field = meta[key]
                customFields.push({ key: key, title: field && field.title ? String(field.title) : key })
            })
        } catch (error) {
            logger.warn("could not parse the custom field definitions of gist " + item.gist)
        }
    }
    return { version: version, customFields: customFields }
}

function isNotFound(error) {
    // github.call rethrows errors as plain Error objects, so the status is
    // only available through the message
    return /not found/i.test(String((error && error.message) || error || ""))
}

async function lookupUser(login, owner) {
    const key = login.toLowerCase()
    const cached = lookupCache.get(key)
    if (cached && Date.now() - cached.at < LOOKUP_TTL_MS) {
        return cached
    }
    let data
    try {
        const res = await github.callWithGitHubApp({
            obj: "users",
            fun: "getByUsername",
            arg: { username: login },
            // only used when no installation token is available for the owner
            token: config.server.github.token,
            owner: owner
        })
        data = res ? res.data : null
    } catch (error) {
        if (isNotFound(error)) {
            throw rowError("unknown_user", "GitHub user not found")
        }
        throw error
    }
    if (!data || !data.id || !data.login) {
        throw rowError("unknown_user", "GitHub user not found")
    }
    const entry = { login: data.login, id: data.id, at: Date.now() }
    if (lookupCache.size >= LOOKUP_CACHE_LIMIT) {
        lookupCache.clear()
    }
    lookupCache.set(key, entry)
    return entry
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

module.exports = {
    requireAdmin: requireAdmin,
    badRequest: badRequest,
    rowError: rowError,
    summarize: summarize,
    mapLimit: mapLimit,
    getLinkedItem: getLinkedItem,
    ownerOf: ownerOf,
    getGistInfo: getGistInfo,
    lookupUser: lookupUser,
    parseCustomFields: parseCustomFields
}
