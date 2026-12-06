<template lang="pug">
  .download-app
    a.btn.btn-sm.btn-info.btn-new-session(@click='newSession()', :title='$root.lang.newUpload')
      icon.fa-fw(name="cloud-upload-alt")
      span.hidden-xs  {{ $root.lang.newUpload }}
    .alert.alert-danger(v-show="error")
      strong
        icon.fa-fw(name="exclamation-triangle")
        |  {{ error }}
    .well(v-if='needsPassword')
      h3 {{ $root.lang.password }}
      .form-group
        input.form-control(type='password', v-model='password', @keyup.enter='password.length && fetchBucket()' autofocus)
      p.text-danger(v-show='passwordWrong')
        strong {{ $root.lang.accessDenied }}
      |
      button.decrypt.btn.btn-primary(:disabled='password.length<1', @click='fetchBucket()')
        icon.fa-fw(name="key")
        |  {{ $root.lang.decrypt }}
    .panel.panel-primary(v-if='!needsPassword && !loading')
      .panel-heading
        strong {{ $root.lang.files }}
        div.pull-right.btn-group.btn-download-archive(v-if="downloadsAvailable")
          a.btn.btn-sm.btn-default(
            @click="downloadAll('zip')"
            @keydown.enter.prevent="downloadAll('zip')"
            @keydown.space.prevent="downloadAll('zip')"
            :title="$root.lang.zipDownload"
            tabindex="0"
            role="button"
          )
            icon.fa-fw(name="download")
            |  zip
          a.btn.btn-sm.btn-default(
            @click="downloadAll('tar.gz')"
            @keydown.enter.prevent="downloadAll('tar.gz')"
            @keydown.space.prevent="downloadAll('tar.gz')"
            :title="$root.lang.tarGzDownload"
            tabindex="0"
            role="button"
          )
            icon.fa-fw(name="download")
            |  tar.gz
      .panel-body
        table.table.table-hover.table-striped.files
          tbody
            tr(
              v-for='file in files',
              style='cursor: pointer',
              @click='download(file)',
              @keydown.enter.prevent='download(file)',
              @keydown.space.prevent='download(file)',
              tabindex="0",
              role="button"
            )
              td.file-icon
                file-icon(:file='file')
              td
                div.pull-right.btn-group
                  clipboard.btn.btn-sm.btn-default(:value='baseURI + file.url', :title='$root.lang.copyToClipboard', tabindex="0")
                    template(slot-scope="slot")
                      icon(name="check", v-if="slot.state === 'copied'")
                      icon(name="exclamation-triangle", v-else-if="slot.state === 'error'")
                      icon(name="copy", v-else)
                  a.btn.btn-sm.btn-default(
                    href="#",
                    :title="$root.lang.preview",
                    @click.prevent.stop="preview=file",
                    @keydown.enter.prevent.stop="preview=file",
                    @keydown.space.prevent.stop="preview=file",
                    tabindex="0",
                    role="button",
                    v-if="file.previewType"
                  )
                    icon(name="eye")
                icon.pull-right.text-success.downloaded(name="check", v-show='file.downloaded')
                p
                  strong {{ file.metadata.name }}
                  small.file-size(v-if="isFinite(file.size)") ({{ humanFileSize(file.size) }})
                p {{ file.metadata.comment }}

    preview-modal(:preview="preview", :files="previewFiles", :max-size="config.maxPreviewSize", @close="preview=false")

</template>


<script>
  "use strict";

  import FileIcon from './common/FileIcon.vue';
  import Clipboard from './common/Clipboard.vue';
  import PreviewModal from './Download/PreviewModal.vue';
  import { getPreviewType, extractSidFromPathname } from './common/previewType.js';

  import 'vue-awesome/icons/cloud-upload-alt';
  import 'vue-awesome/icons/exclamation-triangle';
  import 'vue-awesome/icons/copy';
  import 'vue-awesome/icons/check';
  import 'vue-awesome/icons/download';
  import 'vue-awesome/icons/key';
  import 'vue-awesome/icons/eye';

  export default {
    name: 'app',
    components: { FileIcon, Clipboard, PreviewModal },
    data () {
      return {
        files: [],
        sid: extractSidFromPathname(document.location.pathname),
        baseURI: this.$root.baseURI,
        passwordWrong: false,
        needsPassword: false,
        loading: true,
        password: '',
        content: '',
        error: '',
        config: {},
        archiveToken: '',
        preview: false
      }
    },

    computed: {
      downloadsAvailable: function() {
        if (!this.archiveToken) return false;
        return this.files.filter(f => !f.downloaded || f.metadata.retention !== 'one-time').length > 1
      },
      previewFiles: function() {
        return this.files.filter(f => !!f.previewType);
      }

    },

    methods: {

      download(file) {
        if(file.downloaded && file.metadata.retention === 'one-time') {
          alert(this.$root.lang.oneTimeDownloadExpired);
          return;
        }
        const aEl = document.createElement('a');
        aEl.setAttribute('href', file.url);
        aEl.setAttribute('download', file.metadata.name);
        aEl.style.display = 'none';
        document.body.appendChild(aEl);
        aEl.click();
        document.body.removeChild(aEl);
        file.downloaded = true;
      },

      async downloadAll(format) {
        let token = this.archiveToken;
        if (!token) {
          console.error('Archive token not found.');
          return;
        }
        document.location.href = this.$root.baseURI
          + '/files/' + this.sid + '++'
          + this.archiveToken + '.' + format;
        this.files.forEach(f => { f.downloaded = true; })
      },

      humanFileSize(fileSizeInBytes) {
        let i = -1;
        const byteUnits = [' kB', ' MB', ' GB', ' TB', 'PB', 'EB', 'ZB', 'YB'];
        let size = fileSizeInBytes;
        do {
          size = size / 1024;
          i++;
        }
        while(size > 1024);
        return Math.max(size, 0.01).toFixed(2) + byteUnits[i];
      },

      newSession() {
        document.location.href = this.$root.baseURI;
      },

      isFinite(value) {
        if(typeof value !== 'number') return false;
        return !(value !== value || value === Infinity || value === -Infinity);
      },

      showBucket(data) {
        this.config = data.config;
        this.archiveToken = data.archiveToken || '';
        this.files = data.items.map(f => {
          return Object.assign(f, {
            downloaded: false,
            previewType: getPreviewType(f, this.config.maxPreviewSize)
          });
        });
        this.loading = false;
        this.needsPassword = false;
      },

      fetchBucket() {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', this.sid + '.json');
        if(this.password) {
          // headers only carry Latin-1, so send anything beyond ASCII base64-encoded
          if (/^[\x20-\x7e]*$/.test(this.password)) {
            xhr.setRequestHeader('x-download-pass', this.password);
          } else {
            const bytes = new TextEncoder().encode(this.password);
            xhr.setRequestHeader('x-download-pass-b64', btoa(String.fromCharCode(...bytes)));
          }
        }
        xhr.onload = () => {
          if (xhr.status === 200) {
            try {
              this.showBucket(JSON.parse(xhr.responseText));
            }
            catch (e) {
              this.error = e.toString();
            }
          } else if (xhr.status === 401) {
            if(this.needsPassword) {
              this.passwordWrong = true;
            } else {
              this.needsPassword = true;
            }
            this.loading = false;
          } else {
            this.error = `${ xhr.status } ${ xhr.statusText }: ${ xhr.responseText }`;
            this.loading = false;
          }
        };
        xhr.onerror = () => {
          this.error = 'Network error: failed to load files.';
          this.loading = false;
        };
        xhr.send();
      },
    },

    beforeMount() {
      // wizard: the page carries the file list, or says that the bucket needs a password
      // (download.pug); only an entered password is sent to the server
      const preload = window.PSITRANSFER_PRELOAD || {};
      if (preload.bucket) {
        this.showBucket(preload.bucket);
      } else if (preload.needsPassword) {
        this.needsPassword = true;
        this.loading = false;
      } else {
        this.fetchBucket();
      }
    }
  }
</script>
