// Discovery describes a transport contract. A concrete handoff/readback, never this descriptor,
// proves the current generation was received. No installed listening member is implied.
export const archivedRegistrationCapability=Object.freeze({id:'archived-narration-lineage/v1',readiness:'kernel_only_on_matching_frozen_reservation',
  input:'same-ticket immutable registration and parent receipt fingerprints',output:'archived digest comparison; not a live file check or review',
  permissions:Object.freeze(['read_verified_ledger_prefix']),writes:Object.freeze([]),bookkeeping:'one idempotent receipt in the original ledger',
  cost:'no_provider_calls',signsReview:false,fallback:'keep_frozen_do_not_open_media'});
export function narrationReviewCapabilities(){
  return {schema:'narration-review-capabilities/v1',inspectArchivedLineage:archivedRegistrationCapability,
    inspectAsset:{id:'local-bound-wave-inspection/v1',readiness:'requires_bound_checkout_provider',signsReview:false,
      input:'current single-ticket registration and sealed WAV digest',output:'container and PCM digests, size, sample count',
      permissions:['read_single_ticket_ledger','read_bound_audio'],cost:'no_provider_calls',writes:[],
      fallback:'defer_on_pause_lease_unknown_or_unproven_write_scope'},
    receive:{id:'local-audition-wave-transport/v1',readiness:'requires_bound_transport',signsReview:false,
      input:'registered WAV, mono PCM16 24kHz',output:'per-generation PCM digest and sample count',
      permissions:['read_bound_audio'],cost:'local',independentRead:false,fallback:'keep_pending'},
    listen:{id:'independent-narration-listening/v1',requirement:'independent_audio_review',
      readiness:'not_connected',signsReview:false,input:'actual registered waveform',
      output:'independent observation bound to run, revision and WAV digest; not a final-film verdict',
      permissions:[],cost:'not_invoked',fallback:'keep_pending_no_text_fallback',
      admissionRequires:['named_local_pcm_adapter','current_project_and_ticket_grant','independently_adjudicated_zh_first_responses'],
      activeCandidate:null}};
}

// Read only verified kernel frames. Neither a cached role result, a staging manifest,
// nor recipient-supplied labels can declare that anyone listened to this revision.
export function narrationCandidateView(frames,runId) {
  const own=frames?.filter(f=>f.run_id===runId)??[];
  const index=own.findLastIndex(f=>['new','revise','narration_candidate_registered'].includes(f.op));
  const revision=own[index],official=revision?.op==='narration_candidate_registered';
  const c=official||revision?.op==='revise'?revision.payload?.candidate:null;
  if(!official && c?.schema!=='narration-audition/v1')return null;
  const hex=s=>typeof s==='string'&&/^[a-f0-9]{64}$/u.test(s);
  // The formal op invalidates review of this output slot, not the originating contract or planning choice.
  const contract=official?own.slice(0,index).findLast(f=>f.op==='new'||f.op==='revise'):null;
  const valid=(!official||(hex(c?.expectedHead)&&revision.prev_hash===c.expectedHead&&contract?.hash===c.baseRevision))&&
    c?.schema==='narration-audition/v1'&&c.slot==='narration'&&Number.isSafeInteger(c.generation)&&c.generation>=2&&
    hex(revision.hash)&&hex(c.sha256)&&c.asset==='sha256:'+c.sha256&&hex(c.baseRevision)&&hex(c.replacesSHA256)&&
    hex(c.preserveVideoSourceSHA256)&&hex(c.requestSHA256)&&c.required==='independent_audio_review';
  return valid?{status:'registered_unreviewed',generation:c.generation,sha256:c.sha256,revision:revision.hash}:
    {status:'invalid_binding',generation:null,sha256:null,revision:revision.hash??null};
}
