{{- define "component.isolatedTaskRunSpecs" -}}
{{- $tasks := list "clone" "package" "prepare-image-context" }}
{{- if (get (.Values.build.gitopsPromotion | default dict) "enabled") }}
{{- $tasks = concat $tasks (list "select-development-image" "resolve-selected-release") }}
{{- end }}
{{- range $tasks }}
- pipelineTaskName: {{ . }}
  serviceAccountName: cf-idp-source-build
  podTemplate:
    automountServiceAccountToken: false
    enableServiceLinks: false
{{- end }}
{{- end -}}
