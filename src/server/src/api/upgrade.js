// SPDX-FileCopyrightText: 2026 CLA-assistant contributors
//
// SPDX-License-Identifier: Apache-2.0

// Silent upgrade of signers to the current CLA version, for minor revisions
// of the agreement that should not force everybody to sign again.
//
// The pull request validation only accepts signatures of the current CLA
// version, so every edit of the CLA leaves all existing signers "unsigned".
// An upgrade creates one new signature record per user for the current
// version, copied from the user's latest record of an older version. The
// original records, and their PDFs, stay untouched. An upgraded record has
// the origin "upgrade|<admin>", no PDF and is not counted as a signature.
//
// Whether a revision is minor is the decision of the admin; the system
// cannot tell. An upgraded record is no proof that the user agreed to the
// new text.

const mongoose = require("mongoose")
const cla = require("../services/cla")
const logger = require("../services/logger")
const {
    requireAdmin, badRequest, summarize, mapLimit, getLinkedItem,
    ownerOf, getGistInfo, lookupUser, parseCustomFields
} = require("../services/signatureBulk")

const COMMIT_LIMIT = 200
const COMMIT_CONCURRENCY = 4

// the signature records that belong to the CLA of the linked item: of the
// repository, or of the shared gist
function scopeOf(item) {
    const scope = { gist_url: item.gist }
    if (!item.sharedGist) {
        scope.repoId = String(item.repoId)
    }
    return scope
}

// identifies a user by user id. Very old records carry no id; they belong
// to the user that some record of the same CLA has under that login name.
function keyOf(record, logins) {
    if (record.userId !== undefined && record.userId !== null && String(record.userId) !== "") {
        return "id:" + String(record.userId)
    }
    const login = String(record.user || "").toLowerCase()
    return (logins && logins[login]) || ("login:" + login)
}

// a record that still expresses consent: not revoked, and not ended yet
function isValidNow(record, now) {
    if (record.revoked_at) {
        return false
    }
    return !record.end_at || record.end_at.getTime() > now.getTime()
}

async function getCurrentVersion(item) {
    try {
        return (await getGistInfo(item)).version
    } catch (error) {
        logger.warn("upgrade: could not read the CLA gist: " + (error && (error.message || error)))
        const err = new Error("Could not read the CLA from GitHub, please try again later")
        err.status = 502
        throw err
    }
}

// divides the users that ever signed this CLA by their latest record:
// eligible for the upgrade (a valid record of an older version), already on
// the current version, or no longer willing (revoked or terminated)
async function classify(item, version) {
    const CLA = mongoose.model("CLA")
    const now = new Date()
    // in the order the records were created, so that the last one of a user wins
    const records = await CLA.find(scopeOf(item), { pdf: 0 }).sort({ _id: 1 }).lean()

    const logins = {}
    records.forEach((record) => {
        if (record.userId !== undefined && record.userId !== null && String(record.userId) !== "") {
            logins[String(record.user || "").toLowerCase()] = "id:" + String(record.userId)
        }
    })

    const latest = new Map()
    records.forEach((record) => latest.set(keyOf(record, logins), record))

    const state = { eligible: new Map(), onCurrent: new Set(), revoked: new Set(), records: records, logins: logins }
    latest.forEach((record, key) => {
        if (!isValidNow(record, now)) {
            state.revoked.add(key)
        } else if (record.gist_version === version) {
            state.onCurrent.add(key)
        } else {
            state.eligible.set(key, record)
        }
    })
    return state
}

// the newest record with a PDF of every eligible user: what an upgraded
// record can point to as the originally signed document
async function signedDocuments(state) {
    const CLA = mongoose.model("CLA")
    const keys = new Set(state.eligible.keys())
    const ids = state.records.filter((record) => keys.has(keyOf(record, state.logins))).map((record) => record._id)
    const found = ids.length
        ? await CLA.find({ _id: { $in: ids }, pdf: { $exists: true, $ne: null } }, { _id: 1, repoId: 1 }).lean()
        : []
    const withPdf = new Map(found.map((doc) => [String(doc._id), doc]))
    const byKey = new Map()
    // state.records is ordered by creation, so the newest signed document wins
    state.records.forEach((record) => {
        const doc = withPdf.get(String(record._id))
        if (doc) {
            byKey.set(keyOf(record, state.logins), { signatureId: String(doc._id), repoId: doc.repoId == null ? null : String(doc.repoId) })
        }
    })
    return byKey
}

// one new record for the current version, in the shape of a signed record
async function createUpgrade(item, version, source, origin, owner) {
    let user = source.user
    let userId = source.userId
    if (userId === undefined || userId === null || userId === "") {
        // very old records carry no user id, but the validation needs it
        const ghUser = await lookupUser(user, owner)
        user = ghUser.login
        userId = ghUser.id
    }
    const args = {
        user: user,
        userId: userId,
        gist: item.gist,
        gist_version: version,
        created_at: new Date(),
        custom_fields: source.custom_fields,
        origin: origin
    }
    if (!item.sharedGist) {
        args.ownerId = item.orgId
        args.repoId = item.repoId
        args.org_cla = !!item.orgId
        args.owner = item.owner
        args.repo = item.repo
    }
    return cla.create(args)
}

class UpgradeApi {
    // the users that may be upgraded to the current CLA version
    async candidates(req) {
        requireAdmin(req)
        const item = await getLinkedItem(req)
        const version = await getCurrentVersion(item)
        const state = await classify(item, version)
        const documents = await signedDocuments(state)

        const users = Array.from(state.eligible.entries()).map(([key, record]) => ({
            key: key,
            user: record.user,
            userId: record.userId == null ? null : String(record.userId),
            signedAt: record.created_at,
            fromVersion: record.gist_version,
            origin: record.origin || "",
            fields: parseCustomFields(record.custom_fields),
            signedDocument: documents.get(key) || null
        }))
        users.sort((a, b) => String(a.user).toLowerCase().localeCompare(String(b.user).toLowerCase()))

        return {
            repoId: String(item.repoId),
            owner: item.owner,
            repo: item.repo,
            version: version,
            users: users,
            excluded: { current: state.onCurrent.size, revoked: state.revoked.size }
        }
    }

    // create the upgraded record of every listed user that still may be upgraded
    async commit(req) {
        requireAdmin(req)
        const item = await getLinkedItem(req)
        const version = await getCurrentVersion(item)
        const keys = req.args.keys
        if (!Array.isArray(keys) || keys.length === 0) {
            throw badRequest("keys must be a non-empty array")
        }
        const wanted = Array.from(new Set(keys.map(String)))
        if (wanted.length > COMMIT_LIMIT) {
            throw badRequest("Too many users in one request, at most " + COMMIT_LIMIT + " are allowed")
        }

        // decide again at this moment: a user may have signed or revoked meanwhile
        const state = await classify(item, version)
        const owner = ownerOf(item)
        const origin = "upgrade|" + req.user.login

        const results = await mapLimit(wanted, COMMIT_CONCURRENCY, async (key) => {
            const source = state.eligible.get(key)
            if (!source) {
                const onCurrent = state.onCurrent.has(key)
                return {
                    key: key,
                    status: onCurrent ? "exists" : "not_eligible",
                    reason: onCurrent ? "Already on the current version"
                        : (state.revoked.has(key) ? "Signature revoked or terminated" : "No signature of this CLA")
                }
            }
            try {
                const signature = await createUpgrade(item, version, source, origin, owner)
                return { key: key, user: signature.user, status: "upgraded" }
            } catch (error) {
                const unknown = error.rowCode === "unknown_user"
                logger.error("upgrade: could not upgrade " + source.user + ": " + (error && (error.message || error)))
                return {
                    key: key,
                    user: source.user,
                    status: "error",
                    reason: unknown ? "No such GitHub user" : "Could not create the signature"
                }
            }
        })

        return { results: results, summary: summarize(results) }
    }
}

module.exports = new UpgradeApi()
