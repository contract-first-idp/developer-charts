{{- define "api.isolatedClone" -}}
params:
  - {name: repository, value: {{ .repo | quote }}}
  - {name: revision, value: {{ .revision | quote }}}
taskSpec:
  params:
    - {name: repository}
    - {name: revision}
  workspaces: [{name: output}]
  results:
    - {name: COMMIT, description: Checked out Git commit}
  steps:
    - name: clone
      image: registry.redhat.io/openshift-pipelines/pipelines-git-init-rhel9@sha256:dca8662e90f308055c660639aa4aea37e76d0c34c7830f2effcb843f1a7b7bcd
      workingDir: $(workspaces.output.path)
      env:
        - {name: SOURCE_REPOSITORY, value: $(params.repository)}
        - {name: SOURCE_REVISION, value: $(params.revision)}
        - {name: GIT_TERMINAL_PROMPT, value: "0"}
      securityContext:
        runAsNonRoot: true
        allowPrivilegeEscalation: false
        capabilities: {drop: [ALL]}
      script: |
        #!/bin/sh
        set -eu
        git init --quiet {{ .directory }}
        git -C {{ .directory }} fetch --depth=1 --no-tags "$SOURCE_REPOSITORY" "$SOURCE_REVISION"
        git -C {{ .directory }} checkout --quiet --detach FETCH_HEAD
        printf '%s' "$(git -C {{ .directory }} rev-parse HEAD)" > "$(results.COMMIT.path)"
{{- end -}}
