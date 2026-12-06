<template lang="pug">
  .upload-app#uploadApp
    a.btn.btn-sm.btn-info.btn-new-session(
      v-if='!showLogin',
      @click='newSession()',
      @keydown.enter.prevent='newSession()',
      @keydown.space.prevent='newSession()',
      :title='$root.lang.newUpload',
      tabindex="-1",
      role="button"
    )
      icon.fa-fw(name="cloud-upload-alt")
      span.hidden-xs  {{ $root.lang.newUpload }}
    .alert.alert-danger(v-show="error")
      strong
        icon.fa-fw(name="exclamation-triangle")
        |  {{ error }}
    form.well.upload-uploadPassword(v-if='showLogin', @submit.prevent='setUploadPass()')
      .alert.alert-danger(v-if="inviteInvalid")
        strong
          icon.fa-fw(name="exclamation-triangle")
          |  {{ $root.lang.inviteInvalid || 'This upload invite link is invalid or has expired.' }}
      h3 {{ $root.lang.uploadPassword }}
      .form-group
        input.form-control(type='password', v-model='uploadPassword', autofocus)
      p.text-danger(v-show='uploadPasswordWrong')
        strong {{ $root.lang.accessDenied }}
      |
      button.uploadPass.btn.btn-primary(:disabled='uploadPassword.length<1', type="submit")
        icon.fa-fw(name="key")
        |  {{ $root.lang.login }}
    div(v-else-if="$root.configFetched")
      .well(v-show="state === 'uploaded'")
        template(v-if="deleted")
          .pull-right.btn-group.upload-deleted-btns
          h3.text-info.upload-deleted
            icon.fa-fw(name="trash-alt")
            |  {{ $root.lang.uploadDeleted }}
        template(v-else)
          .pull-right.btn-group.upload-success-btns
            a.btn.btn-primary(
              v-if="!disableQrCode",
              @click.prevent="showQrCode",
              @keydown.enter.prevent="showQrCode",
              @keydown.space.prevent="showQrCode",
              href="#",
              :title="$root.lang.showQrCode",
              tabindex="0",
              role="button"
            )
              icon.fa-fw(name="qrcode")
              | QR-Code
            a.btn.btn-primary(
              :href="mailLnk",
              :title="$root.lang.sendViaMail",
              tabindex="0"
            )
              icon.fa-fw(name="envelope")
              |  {{ $root.lang.email }}
            clipboard.btn.btn-primary(
              :value='shareUrl',
              :title="$root.lang.copyToClipboard",
              tabindex="0"
            )
          h3.text-success
            icon.fa-fw(name="check")
            |  {{ $root.lang.uploadCompleted }}
          div.share-link
            span.title {{ $root.lang.downloadLink }}:
            |
            a(:href='shareUrl') {{ shareUrl }}
          div.delete-link(v-if="deleteUrl")
            span.delete-link-url
              span.title {{ $root.lang.deleteLink }}:
              |
              a(:href='deleteUrl') {{ deleteUrl }}
            span.btn-group.delete-link-actions
              clipboard.btn.btn-xs.btn-default(
                :value='deleteUrl',
                :title="$root.lang.copyToClipboard",
                tabindex="0"
              )
              button.btn.btn-xs.btn-danger(
                type="button",
                @click="deleteUpload()",
                :title="$root.lang.deleteNow"
              )
                icon.fa-fw(name="trash-alt")
                |  {{ $root.lang.deleteNow }}
      .row.overall-process(v-show="state === 'uploading'")
        .col-xs-12
          icon.pull-left(name="spinner", scale="2", spin="")
          .overall-process-bar
            .progress
              .progress-bar.progress-bar-success.progress-bar-striped.active(:style="{width: percentUploaded+'%'}")
            small.overall-process-text {{ percentUploaded }}% ({{ humanFileSize(bytesUploaded) }} / {{ humanFileSize(bucketSize) }})
          button.btn.btn-sm.btn-danger(
            type="button",
            @click="cancelUpload()"
          )
            icon.fa-fw(name="times-circle")
            |  {{ $root.lang.cancel }}
      .row
        .col-sm-7
          files
        .col-sm-5
          settings
          .text-right(v-show='showUploadBtn')
            button#uploadBtn.btn.btn-lg.btn-success(@click="$store.dispatch('upload/start')")
              icon.fa-fw(name="upload")
              |  {{ $root.lang.upload }}
          .text-right(v-show="state === 'uploadError'")
            button#uploadRetryBtn.btn.btn-lg.btn-success(@click="$store.dispatch('upload/upload')")
              icon.fa-fw(name="upload")
              |  {{ $root.lang.retry }}
</template>

<script type="text/babel">
  // wizard: the QR encoder is a third of the upload bundle and only used after an upload,
  // so it is fetched once the upload has finished. The click handler stays synchronous
  // when it is already there, which keeps window.open inside the user gesture.
  let qrLib = null;
  const loadQr = () => import(/* webpackChunkName: "qrcode" */ "@nuintun/qrcode").then(m => (qrLib = m));
  import { mapState, mapGetters } from 'vuex';

  import Settings from './Upload/Settings.vue';
  import Files from './Upload/Files.vue';
  import Clipboard from './common/Clipboard.vue'
  import 'vue-awesome/icons/cloud-upload-alt';
  import 'vue-awesome/icons/upload';
  import 'vue-awesome/icons/check';
  import 'vue-awesome/icons/spinner';
  import 'vue-awesome/icons/envelope';
  import 'vue-awesome/icons/qrcode';
  import 'vue-awesome/icons/exclamation-triangle';
  import 'vue-awesome/icons/trash-alt';
  import 'vue-awesome/icons/times-circle';
  import { humanFileSize } from "./Upload/store/upload";


  export default {
    name: 'Upload',
    components: {
      Settings,
      Files,
      Clipboard,
    },

    data() {
      return {
        uploadPassword: '',
        uploadPasswordWrong: null,
        deleted: false,
      }
    },

    computed: {
      ...mapState(['state']),
      ...mapState('config', ['uploadPassRequired', 'uploadPass', 'requireBucketPassword', 'disableQrCode', 'inviteInvalid']),
      ...mapState('upload', ['sid', 'files', 'password']),
      ...mapGetters(['error', 'disabled']),
      ...mapGetters('upload', ['percentUploaded', 'shareUrl', 'deleteUrl', 'bucketSize', 'bytesUploaded',
        'passwordRequired', 'linkNameError']),
      mailLnk: function() {
        return this.$store.state.config
          && this.$store.state.config.mailTemplate
          && this.$store.state.config.mailTemplate.replace('%%URL%%', this.shareUrl);
      },
      showLogin() {
        return this.uploadPassRequired && this.uploadPasswordWrong !== false;
      },
      showUploadBtn() {
        return this.files.length
          && !this.disabled
          && !this.files.some(file => file.error)
          && (this.password || !this.passwordRequired)
          && !this.linkNameError
      }
    },

    watch: {
      state: function(val) {
        if (val === 'uploaded' && !this.disableQrCode) loadQr().catch(() => {});
        if (val === 'uploaded' || val === 'uploadError') {
          const el = document.getElementById('uploadApp');
          if (!el || !el.scrollIntoView) return;
          el.scrollIntoView(true);
        }
      }
    },

    mounted() {
      window.addEventListener('beforeunload', this.onBeforeUnload);
    },

    beforeDestroy() {
      window.removeEventListener('beforeunload', this.onBeforeUnload);
    },

    methods: {
      onBeforeUnload(e) {
        if (this.state === 'uploading') {
          e.preventDefault();
          e.returnValue = '';
          return '';
        }
      },
      cancelUpload() {
        this.$store.dispatch('upload/cancel');
      },
      async deleteUpload() {
        if (!this.deleteUrl) return;
        if (!confirm(this.$root.lang.confirmDeleteUpload || 'Permanently delete this upload?')) return;
        try {
          const res = await fetch(this.deleteUrl, {
            method: 'DELETE',
            headers: { Accept: 'application/json' },
          });
          if (res.ok) {
            this.deleted = true;
          } else {
            this.$store.commit('ERROR', `Delete failed: ${res.status}`);
          }
        } catch (e) {
          this.$store.commit('ERROR', `Delete failed: ${e.message}`);
        }
      },
      newSession() {
        if (!this.deleted && !confirm(this.$root.lang.createNewUploadSession)) return;
        document.location.reload();
      },
      async setUploadPass() {
        try {
          this.$store.commit('config/SET', {uploadPass: this.uploadPassword});
          await this.$store.dispatch('config/fetch');
          this.uploadPasswordWrong = false;
        } catch(e) {
          if(e.code === 'PWDREQ') {
            this.uploadPassword = '';
            this.uploadPasswordWrong = true;
          } else {
            console.error(e);
          }
        }
      },
      async showQrCode() {
        const { Encoder, Byte } = qrLib || await loadQr();
        const qrcode = new Encoder({level: 'H'}).encode(new Byte(this.shareUrl));
        const imgSrc = qrcode.toDataURL(7, 10);
        const data = imgSrc.substr(imgSrc.indexOf(',') + 1);
        const byteCharacters = atob(data);
        const byteNumbers = new Array(byteCharacters.length);
        for (let i = 0; i < byteCharacters.length; i++) {
          byteNumbers[i] = byteCharacters.charCodeAt(i);
        }
        const byteArray = new Uint8Array(byteNumbers);
        const file = new Blob([byteArray], { type: 'image/gif;base64' });
        window.open(URL.createObjectURL(file));
      },
      humanFileSize
    }

  }
</script>
