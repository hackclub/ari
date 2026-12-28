<script lang="ts">
	import CodeBlock from '$lib/components/docs/CodeBlock.svelte';
	import DocSection from '$lib/components/docs/DocSection.svelte';
	import Note from '$lib/components/docs/Note.svelte';
	import { decideArguments, decideReply, reviewFormReply } from '../examples';
</script>

<DocSection id="reviewing" title="Reviewing from a client">
	<p class="docProse">
		A token with <code>Review</code> switched on can review ships, so you can build your own review client.
		Decisions go through the same code as the review screen: the same note, checklist, field and deflation
		rules, your tracks, self-review, claims and second pass. A decision lands in the activity log under
		your name, marked as made through MCP, and the program is told about it the same way.
	</p>
	<p class="docProse">
		Start with <code>get_review_form</code>. It lists the checklist in the order
		<code>decide_submission</code> takes it, the custom fields for the ship's track, the earlier
		change request an approval must confirm in <code>fixChecks</code>, the note rules, and the
		<code>ingestVersion</code> you are reviewing.
	</p>
	<CodeBlock title="get_review_form result" code={reviewFormReply} />
	<p class="docProse">
		Then <code>claim_submission</code>, so no one else picks the ship up while you look at it. A
		claim lasts 30 minutes, claiming again renews it, and <code>release_submission</code> lets it go
		without a decision. Finally send the decision. Hours are settled from the captured evidence
		minus
		<code>deflateSeconds</code>, and the reply says what was approved, in seconds.
	</p>
	<CodeBlock title="decide_submission arguments" code={decideArguments} />
	<CodeBlock title="decide_submission result" tone="green" code={decideReply} />
	<p class="docProse">
		<code>outcome</code> is <code>final</code> when the decision went out,
		<code>held</code> when it waits for second pass, and <code>parked</code> when it waits for fraud
		review. A refused decision lists every missing piece at once and saves nothing. Sending
		<code>ingestVersion</code> makes the decision fail if the ship was updated after you read it.
	</p>
	<Note>
		<p>
			Programs that ask reviewers to re-verify their identity cannot be reviewed with a token:
			<code>get_review_form</code> reports <code>reauthRequired</code>, and the review tools refuse
			those ships, even right after you verified in the browser.
		</p>
	</Note>
</DocSection>
