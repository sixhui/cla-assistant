// SPDX-FileCopyrightText: 2026 CLA-assistant contributors
//
// SPDX-License-Identifier: Apache-2.0

/*global describe, it, beforeEach, afterEach*/
// unit test
const assert = require('assert')
const sinon = require('sinon')

// the app sets the config as a global at startup
global.config = require('../../../server/src/config')

const CLA = require('../../../server/src/documents/cla').CLA
const github = require('../../../server/src/services/github')
const logger = require('../../../server/src/services/logger')
const repo = require('../../../server/src/services/repo')

// services under test
const cla = require('../../../server/src/services/cla')
const claApi = require('../../../server/src/api/cla')
const pullRequest = require('../../../server/src/services/pullRequest')
const status = require('../../../server/src/services/status')
const url = require('../../../server/src/services/url')

const CLA_URL = 'https://gist.github.com/login/gistId'
const VERSION = 'v2'
const SIGNED_AT = '2024-05-06T00:00:00Z'

const committer = (name, id) => ({ name: name, id: id })
// the badge comment is not awaited by the service, let its call run
const settled = () => new Promise((resolve) => setImmediate(resolve))

describe('sign again after the CLA was updated: the earlier signature', () => {
    let query, options
    beforeEach(() => {
        sinon.stub(CLA, 'findOne').callsFake(async (args, projection, opts) => {
            query = args
            options = opts
            return { gist_version: 'v1', created_at: SIGNED_AT }
        })
    })
    afterEach(() => CLA.findOne.restore())

    it('should look for a signature of another version that is neither revoked nor ended', async () => {
        const signature = await cla._getPreviousSignature('alice', 42, 'repo-1', undefined, false, CLA_URL, VERSION)
        assert(signature)
        assert.equal(query.gist_url, CLA_URL)
        assert.equal(query.gist_version.$ne, VERSION)
        assert.equal(query.repoId, 'repo-1')
        assert.equal(query.$or[0].userId, 42)
        assert.equal(query.$or[1].user, 'alice')
        assert.equal(query.$or[1].userId.$exists, false)
        assert.equal(query.$and[0].$or[0].revoked_at.$exists, false)
        assert(query.$and[0].$or[1].revoked_at.$gt instanceof Date)
        assert.equal(query.$and[1].$or[0].end_at.$exists, false)
        assert(query.$and[1].$or[1].end_at.$gt instanceof Date)
        assert.equal(options.sort.created_at, -1)
    })

    it('should not be limited to the repository for a shared CLA', async () => {
        await cla._getPreviousSignature('alice', 42, 'repo-1', undefined, true, CLA_URL, VERSION)
        assert.equal(query.repoId, undefined)
        assert.equal(query.ownerId, undefined)
    })

    it('should look in the organisation for an organisation CLA', async () => {
        await cla._getPreviousSignature('alice', 42, undefined, 'org-1', false, CLA_URL, VERSION)
        assert.equal(query.repoId, undefined)
        assert.equal(query.ownerId, 'org-1')
    })

    it('should find very old signatures by the login only', async () => {
        await cla._getPreviousSignature('alice', undefined, 'repo-1', undefined, false, CLA_URL, VERSION)
        assert.equal(query.$or.length, 1)
        assert.equal(query.$or[0].user, 'alice')
    })

    it('should not query without a user', async () => {
        assert.strictEqual(await cla._getPreviousSignature('', undefined, 'repo-1', undefined, false, CLA_URL, VERSION), null)
        assert(!CLA.findOne.called)
    })
})

describe('sign again after the CLA was updated: the signature check', () => {
    let signatures, lookupFails
    beforeEach(() => {
        signatures = {}
        lookupFails = false
        sinon.stub(CLA, 'findOne').callsFake(async (args) => {
            // the query of the signature check carries the version itself,
            // the lookup of an earlier signature a $ne
            const earlier = args.gist_version && args.gist_version.$ne
            if (earlier && lookupFails) {
                throw new Error('database is busy')
            }
            const id = args.$or && args.$or[0] ? args.$or[0].userId : args.userId
            const signature = signatures[id]
            return earlier ? (signature && signature.earlier) : (signature && signature.current)
        })
        sinon.stub(logger, 'info').callsFake((msg) => assert(msg))
    })
    afterEach(() => {
        CLA.findOne.restore()
        logger.info.restore()
    })

    const check = (users, sharedGist) => cla._checkAll(users, 'repo-1', undefined, !!sharedGist, CLA_URL, VERSION, [new Date()])

    it('should list the committers who signed an earlier version', async () => {
        signatures[1] = { current: { user: 'signed-user' } }
        signatures[2] = { earlier: { gist_version: 'v1', created_at: SIGNED_AT } }
        const result = await check([committer('signed-user', 1), committer('resigner', 2), committer('newcomer', 3)])
        assert.equal(result.signed, false)
        assert.equal(result.userMap.signed[0], 'signed-user')
        assert.equal(result.userMap.not_signed[0], 'resigner')
        assert.equal(result.userMap.not_signed[1], 'newcomer')
        assert.deepEqual(result.userMap.needs_resign, [{ name: 'resigner', signedAt: SIGNED_AT, version: 'v1' }])
        assert.equal(cla.resignScope(result.userMap), 'some')
    })

    it('should report "all" when every unsigned committer has to sign again', async () => {
        signatures[1] = { current: { user: 'signed-user' } }
        signatures[2] = { earlier: { gist_version: 'v1', created_at: SIGNED_AT } }
        const result = await check([committer('signed-user', 1), committer('resigner', 2)])
        assert.deepEqual(result.userMap.needs_resign.map((entry) => entry.name), ['resigner'])
        assert.equal(cla.resignScope(result.userMap), 'all')
    })

    it('should not report anything when nobody signed before', async () => {
        signatures[3] = {}
        const result = await check([committer('newcomer', 3)])
        assert.deepEqual(result.userMap.needs_resign, [])
        assert.equal(cla.resignScope(result.userMap), false)
    })

    it('should ignore a record that carries no version', async () => {
        signatures[2] = { earlier: { save: () => true } }
        const result = await check([committer('resigner', 2)])
        assert.deepEqual(result.userMap.needs_resign, [])
    })

    it('should not fail the check when the lookup fails', async () => {
        signatures[1] = { current: { user: 'signed-user' } }
        lookupFails = true
        const result = await check([committer('signed-user', 1), committer('resigner', 2)])
        assert.equal(result.signed, false)
        assert.equal(result.userMap.signed[0], 'signed-user')
        assert.equal(result.userMap.not_signed[0], 'resigner')
        assert.deepEqual(result.userMap.needs_resign, [])
        assert(logger.info.called)
    })

    it('should tell the scope also without a user map', () => {
        assert.strictEqual(cla.resignScope(undefined), false)
        assert.strictEqual(cla.resignScope({ not_signed: [], needs_resign: [] }), false)
    })
})

describe('sign again after the CLA was updated: the comment', () => {
    let call
    beforeEach(() => {
        call = null
        sinon.stub(github, 'callWithGitHubApp').callsFake(async (args) => {
            call = args
            return { data: [] }
        })
        sinon.stub(repo, 'get').callsFake(async () => null)
    })
    afterEach(() => {
        github.callWithGitHubApp.restore()
        repo.get.restore()
    })

    const resigner = { name: 'resigner', signedAt: SIGNED_AT, version: 'v1' }
    const claUrl = url.claURL('login', 'myRepo', 1)
    const recheckUrl = url.recheckPrUrl('login', 'myRepo', 1)
    const badge = (needsReSign) => `[![CLA assistant check](${url.pullRequestBadge(false, needsReSign)})](${claUrl})`
    const footer = `<sub>You have signed the updated CLA already but the status is still pending? Let us [recheck](${recheckUrl}) it.</sub>`
    const request = `Please review the changes and sign the updated agreement again before we can accept this contribution: [sign the CLA](${claUrl}).<br/>`

    it('should ask to sign again when the single committer signed an earlier version', async () => {
        await pullRequest.badgeComment('login', 'myRepo', 1, false, { signed: [], not_signed: ['resigner'], needs_resign: [resigner] })
        await settled()
        assert.equal(call.fun, 'createComment')
        assert.equal(call.arg.body,
            `${badge(true)} <br/>Thank you for your contribution! Our [Contributor License Agreement](${claUrl}) has been **updated** since resigner signed it on 2024-05-06. ` +
            `${request}${footer}`)
    })

    it('should list every committer when all of them have to sign again', async () => {
        const other = { name: 'other', signedAt: '2024-03-01T00:00:00Z', version: 'v0' }
        await pullRequest.badgeComment('login', 'myRepo', 1, false, { signed: [], not_signed: ['resigner', 'other'], needs_resign: [resigner, other] })
        await settled()
        assert.equal(call.arg.body,
            `${badge(true)} <br/>Thank you for your contribution! Our [Contributor License Agreement](${claUrl}) has been **updated** since resigner and other signed it. ` +
            `${request}<br/>resigner signed an earlier version on 2024-05-06<br/>other signed an earlier version on 2024-03-01<br/>${footer}`)
    })

    it('should tell who has to sign again when only some committers do', async () => {
        await pullRequest.badgeComment('login', 'myRepo', 1, false, { signed: [], not_signed: ['resigner', 'newcomer'], needs_resign: [resigner] })
        await settled()
        assert(call.arg.body.indexOf(`${badge(true)} <br/>Thank you for your submission!`) === 0)
        assert(call.arg.body.indexOf(':recycle: resigner - the CLA was updated since you signed it, please sign it again') >= 0)
        assert(call.arg.body.indexOf(':x: newcomer') >= 0)
    })

    it('should keep the first request for committers who never signed', async () => {
        await pullRequest.badgeComment('login', 'myRepo', 1, false, { signed: [], not_signed: ['newcomer'] })
        await settled()
        assert(call.arg.body.indexOf(`${badge(false)} <br/>Thank you for your submission!`) === 0)
        assert.equal(call.arg.body.indexOf(':recycle:'), -1)
        assert(call.arg.body.indexOf('You have signed the CLA already but the status is still pending?') >= 0)
    })
})

describe('sign again after the CLA was updated: the status', () => {
    let calls, statuses
    beforeEach(() => {
        calls = []
        statuses = []
        sinon.stub(github, 'callWithGitHubApp').callsFake(async (args) => {
            calls.push(args)
            return { data: statuses }
        })
    })
    afterEach(() => github.callWithGitHubApp.restore())

    const update = (args) => status.update(Object.assign({ owner: 'octocat', repo: 'Hello-World', number: 1, token: 'abc', sha: 'sha1' }, args))
    const created = () => {
        const call = calls.find((c) => c.fun === 'createCommitStatus')
        return call ? call.arg : null
    }

    it('should tell that the CLA was updated when every unsigned committer has to sign again', async () => {
        await update({ signed: false, needsReSign: 'all' })
        assert.equal(created().description, 'Contributor License Agreement was updated. Please sign it again.')
        assert.equal(created().state, 'pending')
        assert.equal(created().context, 'license/cla')
    })

    it('should mention both when only some committers have to sign again', async () => {
        await update({ signed: false, needsReSign: 'some' })
        assert.equal(created().description, 'Contributor License Agreement was updated and is not signed by all committers yet.')
    })

    it('should keep the description of a first signature', async () => {
        await update({ signed: false })
        assert.equal(created().description, 'Contributor License Agreement is not signed yet.')
        assert.equal(created().state, 'pending')
    })

    it('should refresh a pending status whose description changed', async () => {
        statuses = [{ context: 'license/cla', state: 'pending', description: 'Contributor License Agreement is not signed yet.' }]
        await update({ signed: false, needsReSign: 'all' })
        assert.equal(created().description, 'Contributor License Agreement was updated. Please sign it again.')
    })

    it('should leave a status whose state and description are unchanged', async () => {
        statuses = [{ context: 'license/cla', state: 'pending', description: 'Contributor License Agreement was updated. Please sign it again.' }]
        await update({ signed: false, needsReSign: 'all' })
        assert.strictEqual(created(), null)
    })
})

describe('sign again after the CLA was updated: the badge', () => {
    it('should use a badge of its own', () => {
        assert.equal(url.pullRequestBadge(false, true), url.pullRequestBadge(false).replace('not_signed', 're_sign'))
        assert.equal(url.pullRequestBadge(false, false), url.pullRequestBadge(false))
        assert.equal(url.pullRequestBadge(true, true), url.pullRequestBadge(true))
    })
})

describe('sign again after the CLA was updated: the validation of a pull request', () => {
    afterEach(() => {
        cla.isClaRequired.restore()
        cla.check.restore()
        status.update.restore()
        pullRequest.badgeComment.restore()
    })

    it('should hand the scope of the re-signature to the status and the comment', async () => {
        const resigner = { name: 'resigner', signedAt: SIGNED_AT, version: 'v1' }
        sinon.stub(cla, 'isClaRequired').resolves(true)
        sinon.stub(cla, 'check').resolves({ signed: false, userMap: { signed: [], not_signed: ['resigner'], unknown: [], needs_resign: [resigner] } })
        const updated = sinon.stub(status, 'update').resolves()
        const commented = sinon.stub(pullRequest, 'badgeComment').resolves()
        await claApi.validatePullRequest({ repo: 'myRepo', owner: 'owner', number: 1, token: 'abc' },
            { gist: CLA_URL, repoId: 'repo-1', token: 'abc', owner: 'owner', repo: 'myRepo' })
        assert.equal(updated.firstCall.args[0].signed, false)
        assert.equal(updated.firstCall.args[0].needsReSign, 'all')
        assert.equal(commented.firstCall.args[3], false)
        assert.equal(commented.firstCall.args[4].needs_resign[0].name, 'resigner')
    })
})
