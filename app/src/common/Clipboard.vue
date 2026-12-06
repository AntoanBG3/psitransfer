<!--
# Clipboard Component
Copies a string into the clipboard

## Props
* value: String

## Slots
* default: Replaces inner content
* text:    Replaces the text
-->

<template lang="pug">
  span(
    role="button",
    @click.stop="copy()",
    @keydown.enter.prevent.stop="copy()",
    @keydown.space.prevent.stop="copy()",
    style="cursor: pointer"
  )
    slot(:state='state')
      icon.fa-fw(name="copy", v-if="state==='pristine'")
      icon.fa-fw(name="check", v-if="state==='copied'")
      icon.fa-fw(name="exclamation-triangle", v-if="state==='error'")
      slot(name='text')  {{ $root.lang.clipboard }}
</template>


<script type="text/babel">
  import 'vue-awesome/icons/check';
  import 'vue-awesome/icons/copy';
  import 'vue-awesome/icons/exclamation-triangle';

  export default {
    name: "Clipboard",
    props: {
      value: {
        type: String,
        required: true
      }
    },
    data() {
      return {
        state: 'pristine', // copied, error
        resetTimer: null,
      };
    },
    beforeDestroy() {
      if (this.resetTimer) clearTimeout(this.resetTimer);
    },
    methods: {
      setState(next) {
        this.state = next;
        this.$emit('change', this.state);
        if (this.resetTimer) clearTimeout(this.resetTimer);
        this.resetTimer = setTimeout(() => {
          this.state = 'pristine';
          this.resetTimer = null;
        }, 1500);
      },
      fallbackCopy() {
        let el = document.createElement('textarea');
        Object.assign(el.style, {
          position: 'fixed',
          opacity: '0',
          left: '-200%'
        });
        el.value = this.value;
        document.body.appendChild(el);

        let success = false;
        try {
          el.select();
          success = document.execCommand('copy');
        }
        catch(e) {
          alert(this.$root.lang.oldBrowserError);
          console.error(e);
        }
        document.body.removeChild(el);
        this.setState(success ? 'copied' : 'error');
      },
      copy() {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(this.value)
            .then(() => this.setState('copied'))
            .catch(() => this.fallbackCopy());
          return;
        }
        this.fallbackCopy();
      }
    }
  };
</script>
