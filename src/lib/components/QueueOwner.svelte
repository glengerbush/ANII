<script lang="ts">
  let {name}:{name:string}=$props();
</script>

<button type="button" disabled class="compact-action queue-owner">{name}'s queue</button>

<style>
  .queue-owner:disabled {
    min-width: 6.25rem;
    max-width: 9rem;
    white-space: normal;
    overflow-wrap: anywhere;
    border-color: var(--blue);
    color: var(--blue);
    background: var(--blue-fill);
    opacity: 1;
    cursor: default;
  }
  @media (max-width: 600px) {
    .queue-owner:disabled { max-width: 6.25rem; }
  }
</style>
