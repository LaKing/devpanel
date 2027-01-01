import { readEvents } from '../server/runtime/store.mjs'
import YAML from 'yaml'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { engineFixture, scriptFor, blocking } from './fakes/fixture.mjs'
import { startRun, releaseWorkspace } from '../server/runtime/launch.mjs'
import { resolvePlaybook } from '../server/config/load.mjs'
import { executeRelease, stagedRelease, recoverRelease } from '../server/runtime/release.mjs'
import { runProcess } from '../server/runtime/process.mjs'
import { captureWindow } from '../server/runtime/current-window.mjs'
import { publishFindings } from '../server/runtime/tactical-issues.mjs'
import { stagingRunCoverage, stagingPendingReport } from '../server/staging-coverage.mjs'
import { runResult } from '../server/runtime/run-result.mjs'
import { explainRun } from '../server/runtime/run-explanation.mjs'
import { finderTags } from '../src/report-tags.mjs'
const fence=o=>'```json\n'+JSON.stringify(o)+'\n```'
const revision=p=>(p.match(/Current revision: (sha256:[a-f0-9]{64})/)??[])[1]??null
const finding={key:'missing-check',kind:'bug',title:'Missing check',description:'A check is missing.',evidence:['source.txt:1'],acceptanceCriteria:['Reject invalid input']}
const start=async(f,options={})=>startRun({expectConfigHash:(await resolvePlaybook(f.playbookId,{root:f.configRoot,runOptions:options,projectId:'devpanel-project'})).resolved.configHash,playbookId:f.playbookId,issue:{...f.issue,project:'devpanel-project'},issuePath:f.issuePath,projectPath:f.projectPath,harnesses:f.harnesses,stepStore:f.stepStore,workspaceProvider:f.workspaceProvider,configRoot:f.configRoot,probe:f.probe,clock:f.clock,deliveryProvider:f.delivery,runOptions:options,emit:f.emit??null})
function script({seen=[],rejectFirst=false,disposition='no-findings',refresh=false}={}){
 let refreshed=false
 return turn=>{
  seen.push(turn)
  const {stepId,role,round,prompt}=turn
  if(stepId==='authorize-release')return fence({targetRole:'release-operator',prompt:'Proceed with installed operation',releaseApproved:true})
  if(stepId.startsWith('brief')){
   const windowDecision=refresh&&!refreshed?'refresh-evidence':'keep';refreshed=true
   return fence({targetRole:'worker',prompt:'Investigate every criterion.',windowDecision})
  }
  if(stepId.startsWith('investigate'))return fence({...(prompt.includes('`releaseAssessment`') ? {verdict:'approved'} : {}),summary:'Read source and logs',findings:disposition==='accepted'?[finding]:[],openQuestions:[]})
  if(stepId==='disposition')return fence({disposition,reasoning:'Read all reports',response:'Thank you for the report.',issues:disposition==='accepted'?[finding]:[]})
  if(stepId.startsWith('audit-')){
   const findings=rejectFirst&&role==='auditor-1'&&round===0?[blocking('auditor-1-failure')]:[]
   return fence({verdict:findings.length?'changes-needed':'approved',artifactRevision:stepId.includes('implement')?revision(prompt):null,findings,priorFindings:[{id:'auditor-1-failure',disposition:'addressed',reason:'fixed'}]})
  }
  if(stepId==='implement')return fence({summary:'Implemented',basedOnRevision:revision(prompt)})
  if(stepId==='confirm')return fence({satisfied:true,criteria:[{id:'AC1',met:true}],...(revision(prompt)?{revision:revision(prompt)}:{})})
  return scriptFor()(turn)
 }
}
export default async function(t){
 t.section('optional seats and every occupied auditor must agree')
 const seen=[];const f=await engineFixture({playbook:'implementation',script:script({seen,rejectFirst:true})})
 const options={participants:{'auditor-1':{model:'gpt-6-astra'},'auditor-2':{model:'gpt-6-astra'}}}
 const engine=await start(f,options);await engine.drive()
 t.eq('completed only after correction',engine.run.status,'completed')
 t.eq('two implementation rounds',seen.filter(x=>x.stepId==='implement').length,2)
 t.eq('both occupied auditors review both rounds',seen.filter(x=>x.stepId.startsWith('audit')).length,4)
 t.ok('coordinator sees first auditor concern despite second approval',seen.find(x=>x.stepId==='brief-implement'&&x.round===1)?.prompt.includes('auditor-1-failure'))
 t.eq('approval recorded for each seat',engine.run.approvals.map(x=>x.role).sort(),['auditor-1','auditor-2'])
 await releaseWorkspace(engine)
 const wrappedTurns=[]
 const regular=script({seen:wrappedTurns})
 const wrapped=await engineFixture({playbook:'implementation',script:turn=>{
  const original=regular(turn)
  return turn.stepId==='implement'?fence({authorArtifact:{summary:'Implemented',basedOnRevision:revision(turn.prompt)}}):original
 }})
 const we=await start(wrapped,options);await we.drive()
 const writer=we.run.steps.find(s=>s.stepId==='implement')
 t.eq('an exact author envelope reaches closure in a single author call', [we.run.status,wrappedTurns.filter(x=>x.stepId==='implement').length], ['completed',1])
 t.eq('the record retains raw author text and the normalisation', [writer.response.includes('"authorArtifact"'),we.outputs[writer.number].diagnostics.unwrapped], [true,[0]])
 t.eq('both auditors still approve the recorded candidate',we.run.approvals.map(a=>a.revision),[writer.revision,writer.revision])
 await releaseWorkspace(we)
 const missing=await resolvePlaybook('implementation',{root:f.configRoot,runOptions:{participants:{implementer:null}}})
 t.ok('required seat cannot be cleared',!missing.ok)
 const none=await resolvePlaybook('implementation',{root:f.configRoot,runOptions:{participants:{'auditor-1':null}}})
 t.ok('empty optional seat resolves',none.ok)
 t.section('plan consensus precedes implementation and stale code approvals are refused')
 const ps=[];const pf=await engineFixture({playbook:'plan-and-implement',script:script({seen:ps,rejectFirst:true})})
 const pe=await start(pf,{participants:Object.fromEntries([1,2,3,4].map(i=>[`auditor-${i}`,{model:'gpt-6-astra'}]))});await pe.drive()
 t.eq('both consensus loops complete',pe.run.status,'completed')
 const firstImplementation=ps.findIndex(x=>x.stepId==='implement')
 const revisedPlan=ps.filter(x=>x.stepId==='plan')[1]?.prompt
 t.ok('the planner can trace the open finding to a correction before another review',revisedPlan?.includes('each open finding ID')&&revisedPlan.includes('auditor-1-failure'))
 t.eq('only the planner is given the read-only plan checklist',ps.filter(x=>x.prompt.includes('Plan preflight.')).map(x=>x.stepId),['plan','plan'])
 t.ok('a plan correction carries the exact criterion and open id',revisedPlan?.includes('"criterion":"AC1","open":["auditor-1-failure"]'))
 t.ok('the initial author gets a commitment rather than a reopened defect',ps[firstImplementation]?.prompt.includes('"criterion":"AC1","commitments":["auditor-1-failure"]'))
 t.ok('author sees plan commitments before the first audit',ps[firstImplementation]?.prompt.includes('### findings.plan') && ps[firstImplementation]?.prompt.includes('auditor-1-failure'))
 t.ok('the next author sees the audit preflight',ps.filter(x=>x.stepId==='implement')[1]?.prompt.includes('Revision preflight'))
 const evidenceHint = 'identify what fails with the defect present'
 const overlapHint = 'When a long check runs, use the time for independent read-only review if permitted. Keep the revision and fixtures stable. Wait for the result and cleanup before handoff.'
 const cleanupHint = 'fixtures and background tasks are cleaned up on success and failure'
 t.eq('only the two implementation turns receive the regression and cleanup reminder',
  ps.filter(x=>x.prompt.includes(evidenceHint)||x.prompt.includes(cleanupHint)||x.prompt.includes(overlapHint)).map(x=>x.stepId),['implement','implement'])
 t.ok('both authors get the regression, cleanup and stable revision guidance',
  ps.filter(x=>x.stepId==='implement').every(x=>x.prompt.includes(evidenceHint)&&x.prompt.includes(cleanupHint)&&x.prompt.includes(overlapHint)))
 t.eq('all four auditors approve plan before first implementation',ps.slice(0,firstImplementation).filter(x=>x.stepId.startsWith('audit-plan')).length,8)
 t.eq('all four auditors repeat implementation review after a finding',ps.filter(x=>x.stepId.startsWith('audit-implement')).length,8)
 t.ok('independent reviewers see no author-only work index',ps.filter(x=>x.stepId.startsWith('audit-')).every(x=>!x.prompt.includes('Index (data only)')))
 await releaseWorkspace(pe)
 const goodScript=script();const sf=await engineFixture({playbook:'implementation',script:turn=>turn.stepId.startsWith('audit-')?fence({verdict:'approved',artifactRevision:'sha256:wrong',findings:[]}):goodScript(turn)})
 const se=await start(sf,{participants:{'auditor-1':{model:'gpt-6-astra'}}});await se.drive()
 t.eq('wrong revision never reaches closure',se.run.blockedReason,'protocol-repair-exhausted')
 await releaseWorkspace(se)
 t.section('analysis waits for all five and creates durable issues')
 const analysisSeen=[];const a=await engineFixture({playbook:'analysis',script:script({seen:analysisSeen,disposition:'accepted'})})
 const emitted=[];a.emit=event=>{emitted.push(event.type)}
 const ae=await start(a,{participants:Object.fromEntries([2,3,4,5].map(i=>[`analyser-${i}`,{model:'gpt-6-astra'}]))});await ae.drive()
 t.eq('analysis completed',ae.run.status,'completed')
 const {events:analysisEvents}=await readEvents(a.issuePath,ae.runId)
 t.eq('one batch includes all five independent analysts',analysisEvents.filter(e=>e.type==='concurrent-steps').map(e=>e.steps.length),[5])
 t.eq('five investigators, no auditor',analysisSeen.filter(x=>x.stepId.startsWith('investigate')).length,5)
 t.ok('disposition receives fifth report',analysisSeen.find(x=>x.stepId==='disposition')?.prompt.includes('analyser-5'))
 t.eq('issue created',ae.run.reportDisposition?.issues.length,1)
 t.eq('and announced once, for the issue counts of open pages',emitted.filter(type=>type==='issues-created').length,1)
 const receipt=ae.run.reportDisposition.issues[0]
 const created=JSON.parse(await fs.readFile(path.join(path.dirname(a.issuePath),receipt.issueId,'issue.json'),'utf8'))
 t.eq('new issue classified',created.kind,'bug')
 const reportWindow=await captureWindow({issuePath:path.join(path.dirname(a.issuePath),receipt.issueId),runId:'report-input-check',workspace:{path:a.projectPath}})
 t.ok('published issue retains its originating report as input',reportWindow.inputs.some(input=>input.origin==='external-report'))
 const again=await publishFindings({issuePath:a.issuePath,runId:ae.runId,project:'devpanel-project',output:{issues:[finding]}})
 t.eq('publication replay deduplicates',again[0].issueId,receipt.issueId)
 {
  let told=0
  const onCreated=()=>{told++}
  const publish=issues=>publishFindings({issuePath:a.issuePath,runId:ae.runId,project:'devpanel-project',output:{issues},onCreated})
  await publish([finding])
  t.eq('a replay that creates nothing announces nothing',told,0)
  await publish([{...finding,key:'second-check',title:'Second check'},{...finding,key:'third-check',title:'Third check'}])
  t.eq('two created issues are announced once',told,1)
  await publish([{...finding,key:'fourth-check',title:'Fourth check'},{...finding,key:'Bad key'}]).catch(()=>{})
  t.eq('an issue created before a refused finding is announced too',told,2)
 }
 {
  const participants={analyser:{model:'opus-5-6'},'analyser-2':{model:'gpt-6.3-astra'}}
  const [found]=await publishFindings({issuePath:a.issuePath,runId:ae.runId,project:'devpanel-project',participants,output:{issues:[{...finding,key:'found-by',title:'Found by',foundBy:['analyser-2','analyser','analyser-5']}]}})
  const meta=JSON.parse(await fs.readFile(path.join(path.dirname(a.issuePath),found.issueId,'issue.json'),'utf8'))
  t.eq('a finding keeps the models of the seats that proposed it, an empty seat left out',meta.foundBy,['gpt-6.3-astra','opus-5-6'])
  t.eq('they read as tags',finderTags(meta.foundBy).map(tag=>tag.text),['by:Astra','by:Opus'])
  t.eq('a finding without them has none',finderTags(created.foundBy),[])
 }
 await fs.writeFile(path.join(path.dirname(a.issuePath),receipt.issueId,'.archive.json'),'{}')
 const linked=await publishFindings({issuePath:a.issuePath,runId:ae.runId,project:'devpanel-project',output:{issues:[{...finding,existingIssue:receipt.issueId}]}})
 t.eq('archived duplicate is linked without reopening it',linked[0].archived,true)
 t.eq('new evidence stays on source report for archived duplicates',linked[0].evidenceOnSourceIssue,true)
 t.section('a generated finding id an archived issue holds is reused when it is this finding, and refused when not')
 {
  const dir=path.dirname(a.issuePath)
  const folder=path.join(dir,receipt.issueId)
  await a.issues.packArchived('devpanel-project',receipt.issueId)
  const replay=await publishFindings({issuePath:a.issuePath,runId:ae.runId,project:'devpanel-project',output:{issues:[finding]}})
  t.eq('this finding, packed: the same id, read as archived',[replay[0].issueId,replay[0].archived],[receipt.issueId,true])
  t.eq('and no folder beside its bundle',await fs.stat(folder).then(()=>true,()=>false),false)
  // What a restore's reservation looks like from here: an empty folder while the bundle still holds the id.
  await fs.mkdir(folder)
  const during=await publishFindings({issuePath:a.issuePath,runId:ae.runId,project:'devpanel-project',output:{issues:[finding]}})
  t.eq('a held reservation is not adopted',[during[0].issueId,await fs.readdir(folder)],[receipt.issueId,[]])
  await fs.rmdir(folder)
  const summaryFile=path.join(path.dirname(dir),'.archive','devpanel-project',`${receipt.issueId}.json`)
  const summary=JSON.parse(await fs.readFile(summaryFile,'utf8'))
  await fs.writeFile(summaryFile,JSON.stringify({...summary,issue:{...summary.issue,origin:{issue:'another-issue',key:'another-key'}}}))
  const clash=await publishFindings({issuePath:a.issuePath,runId:ae.runId,project:'devpanel-project',output:{issues:[finding]}}).then(()=>null,(e)=>e.message)
  t.ok('another issue holding the id is refused, naming both',Boolean(clash?.includes(receipt.issueId)&&clash?.includes(finding.key)),clash)
  await fs.writeFile(summaryFile,JSON.stringify(summary))
 }
 await releaseWorkspace(ae)
 t.section('evidence refresh repeats investigation; no independent audit still completes honestly')
 const rs=[];const r=await engineFixture({playbook:'analysis',script:script({seen:rs,refresh:true,disposition:'rejected'})});const re=await start(r);await re.drive()
 t.eq('analysis completed',re.run.status,'completed')
 t.eq('rejection stored',re.run.reportDisposition?.disposition,'rejected')
 t.ok('previous evidence window retained',Boolean(re.run.currentWindow.previous))
 t.eq('coordinator re-briefs against refreshed evidence',rs.filter(x=>x.stepId==='brief').length,2)
 await releaseWorkspace(re)
 const z=await engineFixture({playbook:'plan-and-implement',auditor:null,script:script()});const ze=await start(z);await ze.drive()
 t.eq('plan and implementation without auditors can finish',ze.run.status,'completed')
 t.eq('no fabricated approvals',ze.run.approvals.length,0)
 t.eq('closure records that no independent audit occurred',ze.run.closure.independentAudit,false)
 await releaseWorkspace(ze)
 // The Staging playbook was removed (2026-11-07): a staging release is the deployment playbook's default environment.
 t.section('a deployment to staging executes configured operations before verifier seats and records coverage as a staging release')
 const releaseSeen=[];const rf=await engineFixture({playbook:'deployment',script:script({seen:releaseSeen})})
 const environment=id=>({id,ssh:{hostRef:`ssh-config:${id}.invalid`,workdir:'/tmp'},projectRoot:'/tmp/fixture',files:{}})
 const infrastructure={kind:'boilerplate',orientation:'Isolated fixture; no real hosts',staging:environment('stage'),deployments:[environment('production')],testDrive:{requirement:'optional',commands:[{id:'noop',run:'true',required:true}],notes:'Fixture only'}}
 infrastructure.release={targets:{stage:{workdir:rf.projectPath,ownership:'Fixture source only',rollback:'automatic',commands:Object.fromEntries(['inspect','checkpoint','verifyCheckpoint','apply','verifyRelease','restart','observe','test','restore','verifyRestore'].map(id=>[id,{run:'printf verified',timeoutSeconds:10}]))}}}
 await fs.mkdir(path.join(rf.configRoot,'projects'))
 await fs.writeFile(path.join(rf.configRoot,'projects/devpanel-project.yaml'),YAML.stringify({id:'devpanel-project',evidence:[],infrastructure}))
 const rse=await start(rf,{participants:{'verifier-1':{model:'gpt-6-astra'}}})
 // A run delivered before this one: its patch left the bytes the snapshot holds (the fixture's source.txt).
 const carried=await fs.mkdtemp(path.join(os.tmpdir(),'devpanel-carried-'))
 await fs.mkdir(path.join(carried,'runs/delivered/artifacts'),{recursive:true})
 const blob=text=>crypto.createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0`).update(text).digest('hex')
 await fs.writeFile(path.join(carried,'runs/delivered/artifacts/x.patch'),`diff --git a/source.txt b/source.txt\nindex ${blob('old\n')}..${blob('original\n')} 100644\n--- a/source.txt\n+++ b/source.txt\n@@ -1 +1 @@\n`)
 const deliveredRun={runId:'delivered',status:'completed',outcome:'resolved',startedAt:'2026-11-03T00:00:00.000Z',revisions:[{fingerprint:'rev'}],delivery:{action:'apply-to-source',revision:'rev',completedAt:'2026-11-03T00:00:00.000Z',artifactRef:'artifacts/x.patch',application:{verified:true}}}
 const carriedIssue={id:'carried-issue',project:'devpanel-project',path:carried}
 // The engine's clock here is a fixture's, older than the coverage baseline: the snapshot time is stated.
 rse.releaseCoverage=args=>stagingRunCoverage({...args,snapshotAt:'2026-11-03T01:00:00.000Z',project:'devpanel-project',projectPath:rf.projectPath,listIssues:async(_,{archived=false}={})=>archived?[]:[carriedIssue],readRuns:async()=>[deliveredRun],readOperations:async()=>[]})
 await rse.drive()
 t.eq('configured deployment to staging completes',rse.run.status,'completed')
 t.eq('it is a deployment run',rse.run.playbook?.strategy,'deployment')
 t.eq('its receipt is a staging release',[rse.run.release.tactic,rse.run.release.stage,rse.run.productionRelease??null],['staging','staging',null])
 t.eq('a deployment to staging records the delivered run its snapshot carries',rse.run.release.coverage.covered,[{issueId:'carried-issue',runId:'delivered'}])
 t.eq('with none indeterminate',rse.run.release.coverage.indeterminate,[])
 t.eq('its explanation names it',explainRun(rse.run).releaseCoverage.covered,[{issueId:'carried-issue',runId:'delivered'}])
 t.ok('in words',explainRun(rse.run).detail.includes('delivered (carried-issue)'))
 t.eq('it reads as staged',runResult(rse.run).result,'staged')
 {
  // The pending list counts it as a staging release: the delivered run it carried clears.
  const releaseIssue={id:'release-issue',project:'devpanel-project',path:rf.issuePath}
  const report=issues=>stagingPendingReport({project:'devpanel-project',projectPath:rf.projectPath,infrastructure,listIssues:async(_,{archived=false}={})=>archived?[]:issues,readRuns:async dir=>dir===carried?[deliveredRun]:[rse.run],readOperations:async()=>[]})
  const listed=r=>[...r.pending,...r.indeterminate].map(e=>e.runId)
  t.eq('before the release the delivered run is waiting',listed(await report([carriedIssue])),['delivered'])
  t.eq('after the green deployment to staging nothing waits',listed(await report([carriedIssue,releaseIssue])),[])
 }
 await fs.rm(carried,{recursive:true,force:true})
 t.eq('all release stages recorded',rse.run.release.commands.filter(c=>c.status==='completed').length,8)
 t.ok('operator preparation precedes mutation',!releaseSeen.find(x=>x.stepId==='investigate-release-plan')?.prompt.includes('checkpointVerified'))
 t.ok('operator receives execution evidence afterwards',releaseSeen.find(x=>x.stepId==='investigate-release-operator')?.prompt.includes('checkpointVerified'))
 t.eq('release closure records occupied independent verifiers',rse.run.closure.independentAudit,true)
 t.ok('verifier sees operation evidence',releaseSeen.find(x=>x.role==='verifier-1')?.prompt.includes('checkpointVerified'))
 t.ok('command logs are durable files',await fs.access(rse.run.release.commands[0].logFile).then(()=>true,()=>false))
 await releaseWorkspace(rse)
 t.section('deployment environments: staging by default, and staging-then-production touches production only after staging passed')
 {
  const ids=['inspect','checkpoint','verifyCheckpoint','apply','verifyRelease','restart','observe','test','restore','verifyRestore']
  // Every release command appends its environment and id to a log, so the test reads what ran where.
  const deploymentRun=async({releaseEnvironment,failStagingApply=false,stagingConcern=false})=>{
   const seen=[];const df=await engineFixture({playbook:'deployment',script:turn=>{
    if(stagingConcern&&turn.stepId==='investigate-verifier-1')return fence({verdict:'changes-needed',summary:'The staged instance fails its smoke check',findings:[{id:'verifier-1-smoke',description:'Smoke check failed',severity:'major',blocking:true,evidence:['observe log']}],openQuestions:[]})
    return script({seen})(turn)
   }})
   const log=path.join(df.projectPath,'..',`release-${crypto.randomUUID()}.log`)
   const target=env=>({workdir:df.projectPath,ownership:'Fixture source only',rollback:'automatic',commands:Object.fromEntries(ids.map(id=>[id,{run:env==='stage'&&id==='apply'&&failStagingApply?`echo ${env}:${id} >> '${log}'; exit 1`:`echo ${env}:${id} >> '${log}'`,timeoutSeconds:10}]))})
   const infra={kind:'boilerplate',orientation:'Isolated fixture; no real hosts',staging:environment('stage'),deployments:[environment('production-a')],testDrive:{requirement:'optional',commands:[{id:'noop',run:'true',required:true}],notes:'Fixture only'},release:{targets:{stage:target('stage'),'production-a':target('production-a')}}}
   await fs.mkdir(path.join(df.configRoot,'projects'),{recursive:true})
   await fs.writeFile(path.join(df.configRoot,'projects/devpanel-project.yaml'),YAML.stringify({id:'devpanel-project',evidence:[],infrastructure:infra}))
   const options={participants:{'verifier-1':{model:'gpt-6-astra'},'verifier-2':{model:'gpt-6-astra'}},...(releaseEnvironment?{environment:releaseEnvironment}:{})}
   const de=await start(df,options);await de.drive()
   const lines=(await fs.readFile(log,'utf8').catch(()=>'')).split('\n').filter(Boolean)
   return {de,df,seen,lines}
  }
  {
   const {de,seen,lines}=await deploymentRun({})
   t.eq('a deployment with no environment releases to staging and completes (AC1)',[de.run.status,de.run.release.environment,de.run.release.tactic],['completed','stage','staging'])
   t.ok('it records what it carries, so a production start can match it',Boolean(de.run.release.content?.identity))
   t.ok('and never touches production (AC6)',!lines.some(l=>l.startsWith('production-a:'))&&!de.run.productionRelease)
   t.ok('no production phase runs for it',!seen.some(x=>x.stepId.startsWith('investigate-production-')))
   await releaseWorkspace(de)
  }
  {
   const {de,df,seen,lines}=await deploymentRun({releaseEnvironment:'staging-then-production'})
   t.eq('staging-then-production completes (AC5)',de.run.status,'completed')
   t.eq('staging first, then production',[lines.findIndex(l=>l==='stage:test')<lines.findIndex(l=>l==='production-a:inspect'),lines.filter(l=>l.startsWith('production-a:')).length],[true,8])
   t.eq('production promotes this run\'s own staging archive',[de.run.productionRelease.sourceRelease,de.run.productionRelease.sha256],[de.runId,de.run.release.sha256])
   t.ok('the staging gate is recorded',de.run.release.gate?.passed===true)
   const {events}=await readEvents(df.issuePath,de.runId)
   const batches=events.filter(e=>e.type==='concurrent-steps').map(e=>e.steps.map(s=>s.stepId))
   t.eq('independent assessments share a batch only within their release',batches,[
    ['investigate-release-operator','investigate-verifier-1','investigate-verifier-2'],
    ['investigate-production-verifier-1','investigate-production-verifier-2']
   ])
   const order=seen.map(x=>x.stepId)
   t.ok('production is assessed after the staging assessments',order.indexOf('investigate-production-operator')>order.indexOf('investigate-verifier-1')&&order.includes('investigate-production-verifier-1'))
   t.ok('the production receipt is its own file',await fs.access(path.join(df.issuePath,'runs',de.runId,'release-production.json')).then(()=>true,()=>false))
   await releaseWorkspace(de)
  }
  {
   const {de,df,lines}=await deploymentRun({releaseEnvironment:'staging-then-production',failStagingApply:true})
   t.eq('a failed staging ends the run (AC5)',[de.run.status,de.run.outcome],['blocked','unresolved'])
   t.ok('production commands never run',!lines.some(l=>l.startsWith('production-a:')))
   t.ok('and there is no production receipt',!de.run.productionRelease&&!(await fs.access(path.join(df.issuePath,'runs',de.runId,'release-production.json')).then(()=>true,()=>false)))
   await releaseWorkspace(de)
  }
  {
   const {de,seen,lines}=await deploymentRun({releaseEnvironment:'staging-then-production',stagingConcern:true})
   t.eq('a staging verifier concern stops before production',[de.run.status,de.run.blockedReason],['blocked','release-staging-not-passed'])
   t.ok('staging is recovered under its policy',['rolled-back','recovery-required'].includes(de.run.release.status))
   t.ok('production commands never run, and no production seat is asked',!lines.some(l=>l.startsWith('production-a:'))&&!seen.some(x=>x.stepId.startsWith('investigate-production-')))
   t.ok('the explanation says production was not touched',explainRun(de.run).headline.includes('production was not touched'))
   await releaseWorkspace(de)
  }
 }
 t.section('release checkpoints, recovery and promotion identity')
 const tmp=await fs.mkdtemp(path.join(os.tmpdir(),'devpanel-release-test-'))
 try{
  const issuePath=path.join(tmp,'2026-09-13-report');const workspace={path:path.join(tmp,'source')}
  await fs.mkdir(workspace.path,{recursive:true});await fs.mkdir(issuePath);await fs.writeFile(path.join(workspace.path,'app.txt'),'release one')
  const commandIds=['inspect','checkpoint','verifyCheckpoint','apply','verifyRelease','restart','observe','test','restore','verifyRestore']
  const config={workdir:tmp,ownership:'Own app.txt; preserve state.',rollback:'automatic',commands:Object.fromEntries(commandIds.map(id=>[id,{run:id,timeoutSeconds:10}]))}
  const snapshot={tactic:'staging',runOptions:{},infrastructure:{staging:{id:'stage'},deployments:[{id:'prod'}],release:{targets:{stage:config,prod:config}}}}
  let calls=[]
  const execute=async args=>{if(args.command==='tar')return runProcess(args);calls.push(args.args.at(-1));return {code:args.args.at(-1)==='test'?1:0,stdout:'observed',stderr:''}}
  const coldFailure=await executeRelease({issuePath,runId:'cold-checkpoint-failure',workspace,snapshot,execute:async args=>{
   if(args.command==='tar')return runProcess(args)
   return {code:args.args.at(-1)==='verifyCheckpoint'?1:0,stdout:'',stderr:''}
  }})
  t.eq('failed cold checkpoint verification requires recovery',coldFailure.status,'recovery-required')
  t.ok('failed checkpoint never reaches apply',!coldFailure.commands.some(c=>c.id==='apply'))
  const failed=await executeRelease({issuePath,runId:'failed',workspace,snapshot,execute})
  t.eq('test failure restores verified checkpoint',failed.status,'rolled-back')
  t.eq('restore verified',calls.slice(-2),['restore','verifyRestore'])
  const replay=await executeRelease({issuePath,runId:'failed',workspace,snapshot,execute});t.eq('failed operations never automatically repeat',replay.status,'rolled-back');t.eq('one apply',calls.filter(x=>x==='apply').length,1)
  calls=[]
  const goodExecute=async args=>{if(args.command==='tar')return runProcess(args);calls.push(args.args.at(-1));return {code:0,stdout:'ok',stderr:''}}
  const good=await executeRelease({issuePath,runId:'good',workspace,snapshot,execute:goodExecute})
  await fs.writeFile(path.join(issuePath,'runs/good/run.json'),JSON.stringify({status:'completed',outcome:'resolved'}))
  t.eq('success performed all required stages',calls,commandIds.slice(0,8))
  const staged=await stagedRelease(tmp,'good');t.eq('receipt binds artifact',staged.sha256,good.sha256)
  await fs.writeFile(path.join(workspace.path,'app.txt'),'newer untested changes')
  const promoted=await executeRelease({issuePath,runId:'production',workspace,snapshot:{...snapshot,tactic:'deployment',runOptions:{releaseId:'good'}},execute:goodExecute})
  t.eq('production promotes exact tested bytes',promoted.sha256,good.sha256)
  await fs.appendFile(staged.archive,'tamper')
  let refused=false;try{await stagedRelease(tmp,'good')}catch{refused=true}t.ok('tampered staged archive refused',refused)
  const recovered=await recoverRelease({issuePath,runId:'production',snapshot:{...snapshot,tactic:'deployment'},reason:'Verifier found a regression',execute:goodExecute})
  t.eq('verifier rejection also restores',recovered.status,'rolled-back')
  await fs.writeFile(path.join(tmp,'instance.txt'),'previous instance')
  const realCommands={inspect:'test -f instance.txt',checkpoint:'cp instance.txt checkpoint.txt',verifyCheckpoint:'cmp instance.txt checkpoint.txt',apply:'printf new > instance.txt',verifyRelease:'test "$(cat instance.txt)" = new',restart:'true',observe:'cat instance.txt',test:'false',restore:'cp checkpoint.txt instance.txt',verifyRestore:'cmp checkpoint.txt instance.txt'}
  const realSnapshot={...snapshot,infrastructure:{...snapshot.infrastructure,release:{targets:{stage:{...config,commands:Object.fromEntries(Object.entries(realCommands).map(([id,run])=>[id,{run,timeoutSeconds:10}]))}}}}}
  const real=await executeRelease({issuePath,runId:'real-rollback',workspace,snapshot:realSnapshot})
  t.eq('real shell test failure rolls back',real.status,'rolled-back')
  t.eq('previous instance bytes restored',await fs.readFile(path.join(tmp,'instance.txt'),'utf8'),'previous instance')
  const interruptedFile=path.join(issuePath,'runs/interrupted/release.json');await fs.mkdir(path.dirname(interruptedFile),{recursive:true});await fs.writeFile(interruptedFile,JSON.stringify({status:'running',commands:[{id:'apply',status:'running'}]}))
  const interrupted=await executeRelease({issuePath,runId:'interrupted',workspace,snapshot,execute:()=>{throw new Error('must not replay')}})
  t.eq('interrupted operation requires recovery',interrupted.status,'recovery-required')
  const log=path.join(tmp,'service.log');await fs.writeFile(log,'earlier\nnewest\n')
  const window=await captureWindow({issuePath,runId:'window',workspace,evidence:[{name:'service',path:log,maxBytes:7}]})
  t.eq('bounded log capture is explicit',window.files[0].truncated,true)
  await fs.writeFile(log,'later');t.eq('captured bytes do not change with live log',await fs.readFile(window.files[0].file,'utf8'),'newest\n')
 }finally{await fs.rm(tmp,{recursive:true,force:true})}
}
