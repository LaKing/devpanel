import { archiveState } from '../issue-archive.mjs'
import { archivedIdHolders, packedSummary } from '../issue-bundle.mjs'
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { writeJson } from './persistence.mjs'
import { withLock } from './lock.mjs'
import { openedBy } from '../opened-by.mjs'

// How long a publication waits for another one of the same project. Runs that end together queue here, and a run that gives up
// fails after all its model work is done: seen with 10 s in a project of 1500 issues and ten live runs.
const PUBLICATION_WAIT_MS = 120000
const READS_AT_ONCE = 32

// The project's published findings, identity -> issue folder. Read once per publication, under its lock: no other publication
// creates one meanwhile, and the keys of one publication differ. Reading every issue again for each finding took minutes.
async function publishedFindings (projectDir) {
  const names = (await fs.readdir(projectDir,{withFileTypes:true})).filter(entry=>entry.isDirectory()).map(entry=>entry.name)
  const found = new Map()
  for (let at=0; at<names.length; at+=READS_AT_ONCE) {
    await Promise.all(names.slice(at,at+READS_AT_ONCE).map(async name=>{
      const record = await fs.readFile(path.join(projectDir,name,'issue.json'),'utf8').then(JSON.parse).catch(()=>null)
      if (record?.findingIdentity) found.set(record.findingIdentity,name)
    }))
  }
  return found
}

// Scoped to the source issue's project directory. Stable identities survive a
// crash between creating an issue and recording the coordinator's receipt.
// `participants` (the run's, by role) turns a finding's `foundBy` roles into the models that held those seats: the issue
// keeps the models, since a later configuration may give the seat to another one.
// `onCreated` is called once, after the last write, when at least one issue was created: also when a later finding is refused.
export async function publishFindings ({ issuePath, runId, project, output, participants = null, onCreated = null }) {
  const projectDir = path.dirname(issuePath)
  let created = false
  return withLock(path.join(projectDir, '.tactical-issues.lock'), {purpose:'finding-publication',waitMs:PUBLICATION_WAIT_MS}, async () => {
    const receipts = []
    const keys = new Set()
    let published = null
    for (const finding of output.issues) {
      if (!/^[a-z0-9-]+$/.test(finding.key)) throw new Error('invalid finding key')
      if (keys.has(finding.key)) throw new Error(`duplicate finding key: ${finding.key}`)
      keys.add(finding.key)
      const identity = crypto.createHash('sha256').update(`${path.basename(issuePath)}\0${finding.key}`).digest('hex')
      let id = finding.existingIssue
      let heldByThisFinding = false
      if (id) {
        if (!/^\d{4}-\d{2}-\d{2}-[a-z0-9-]+$/.test(id)) throw new Error('invalid existing issue identity')
        const stat = await fs.lstat(path.join(projectDir,id)).catch(error=>{if(error.code==='ENOENT')return null;throw error})
        // An archived issue packed out of the folder still exists; it takes no new steps.
        const packed = !stat && await packedSummary(path.dirname(projectDir),path.basename(projectDir),id)
        if (!packed && (!stat || !stat.isDirectory() || stat.isSymbolicLink())) throw new Error('existing issue must belong to this project')
      } else {
        published ??= await publishedFindings(projectDir)
        id = published.get(identity)
        if (!id) {
          const now = new Date()
          const date = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`
          const slug = finding.title.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'').slice(0,45) || finding.kind
          id=`${date}-${slug}-${identity.slice(0,10)}`
          const dir=path.join(projectDir,id)
          const issuesDir=path.dirname(projectDir)
          // An archived issue holds this id: this finding, already published and packed, or a collision named whole.
          const heldByArchive=async()=>{
            if(!(await archivedIdHolders(issuesDir,project,id)).length)return false
            const origin=(await packedSummary(issuesDir,project,id))?.issue?.origin
            if(origin?.issue!==path.basename(issuePath)||origin?.key!==finding.key)throw new Error(`finding "${finding.key}" of ${path.basename(issuePath)} needs the id ${id}, which an archived issue holds; neither may replace the other, so choose a different stable key`)
            return true
          }
          let reuse=await heldByArchive()
          if(!reuse){
            let made=true
            try { await fs.mkdir(dir) } catch(error) {
              if(error.code!=='EEXIST')throw error
              made=false
              // A restore's reservation is empty too: it reads as held, and is never adopted.
              reuse=await heldByArchive()
              if(!reuse){
                const stat=await fs.lstat(dir)
                if(!stat.isDirectory()||stat.isSymbolicLink())throw new Error('finding issue path is not a directory')
                const existing=await fs.readFile(path.join(dir,'issue.json'),'utf8').then(JSON.parse).catch(()=>null)
                if(existing?.findingIdentity!==identity && (await fs.readdir(dir)).length)throw new Error('finding issue identity collides with existing issue; choose a different stable key')
              }
            }
            if(made&&(await archivedIdHolders(issuesDir,project,id)).length){
              await fs.rmdir(dir).catch(()=>{})
              reuse=await heldByArchive()
            }
          }
          heldByThisFinding=reuse
          if(!reuse){
            const foundBy=[...new Set((finding.foundBy??[]).map(role=>participants?.[role]?.model).filter(Boolean))]
            await writeJson(path.join(dir,'issue.json'),{name:finding.title,slug:id.slice(11),project,status:'open',kind:finding.kind,openedOn:date,openedAt:new Date().toISOString(),findingIdentity:identity,origin:{issue:path.basename(issuePath),runId,key:finding.key},openedBy:openedBy({user:'engine',from:{project,issueId:path.basename(issuePath),runId,via:'finding'}}),...(foundBy.length?{foundBy}:{})})
            created=true
          }
        }
      }
      const report = `# ${finding.title}\n\n${finding.description}\n\nKind: ${finding.kind}\n\nEvidence:\n${finding.evidence.map(x=>`- ${x}`).join('\n')}\n\nAcceptance criteria:\n${finding.acceptanceCriteria.map(x=>`- ${x}`).join('\n')}\n\nSource: ${path.basename(issuePath)}, run ${runId}, finding ${finding.key}.\n`
      // Attach via the normal allocator, which handles numbering and replay.
      const { createStepAt } = await import('./tactical-step-store.mjs')
      // A folder answers for itself, whatever a bundle of its id holds.
      const folder=await fs.stat(path.join(projectDir,id)).then(()=>true,()=>false)
      const archived=heldByThisFinding || (folder ? Boolean(await archiveState(path.join(projectDir,id))) : Boolean(await packedSummary(path.dirname(projectDir),path.basename(projectDir),id)))
      if (!archived) await createStepAt(path.join(projectDir,id),{name:'investigation',response:report,origin:'external-report',invocationId:`finding:${runId}:${identity}`})
      receipts.push({key:finding.key,kind:finding.kind,title:finding.title,issueId:id,linked:Boolean(finding.existingIssue),archived,evidenceOnSourceIssue:archived})
    }
    return receipts
  }).finally(() => { if (created) onCreated?.() })
}
