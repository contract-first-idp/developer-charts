{{- define "api.taskRunSpecs" -}}
{{- if .Values.isolated }}
{{- range list "clone" "clone-spectral-rules" "spectral" }}
- pipelineTaskName: {{ . }}
  serviceAccountName: cf-idp-source-build
  podTemplate:
    automountServiceAccountToken: false
    enableServiceLinks: false
{{- end }}
{{- end }}
- pipelineTaskName: publish-git-version
{{- if .Values.isolated }}
  serviceAccountName: cf-idp-source-build
{{- end }}
  podTemplate:
{{- if .Values.isolated }}
    automountServiceAccountToken: false
    enableServiceLinks: false
{{- end }}
    env:
      - {name: APICURIO_AUTH_SERVER_URL, value: {{ .Values.schemaRegistry.authServerUrl | quote }}}
      - {name: APICURIO_CLIENT_ID, valueFrom: {secretKeyRef: {name: apicurio-client, key: client-id}}}
      - {name: APICURIO_CLIENT_SECRET, valueFrom: {secretKeyRef: {name: apicurio-client, key: client-secret}}}
- pipelineTaskName: publish-release-version
{{- if .Values.isolated }}
  serviceAccountName: cf-idp-source-build
{{- end }}
  podTemplate:
{{- if .Values.isolated }}
    automountServiceAccountToken: false
    enableServiceLinks: false
{{- end }}
    env:
      - {name: APICURIO_AUTH_SERVER_URL, value: {{ .Values.schemaRegistry.authServerUrl | quote }}}
      - {name: APICURIO_CLIENT_ID, valueFrom: {secretKeyRef: {name: apicurio-client, key: client-id}}}
      - {name: APICURIO_CLIENT_SECRET, valueFrom: {secretKeyRef: {name: apicurio-client, key: client-secret}}}
{{- if .Values.microcks.enabled }}
- pipelineTaskName: microcks-import
{{- if .Values.isolated }}
  serviceAccountName: cf-idp-source-build
{{- end }}
  podTemplate:
{{- if .Values.isolated }}
    automountServiceAccountToken: false
    enableServiceLinks: false
{{- end }}
    env:
      - {name: MICROCKS_URL, value: {{ .Values.microcks.url | quote }}}
      - {name: MICROCKS_CLIENT_ID, valueFrom: {secretKeyRef: {name: microcks-client, key: client-id}}}
      - {name: MICROCKS_CLIENT_SECRET, valueFrom: {secretKeyRef: {name: microcks-client, key: client-secret}}}
{{- end }}
{{- end -}}
