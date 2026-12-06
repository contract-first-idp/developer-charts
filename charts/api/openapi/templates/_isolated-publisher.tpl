{{- define "api.isolatedPublisher" -}}
workspaces: [{name: source, workspace: source, subPath: source}]
taskSpec:
  workspaces: [{name: source, readOnly: true}]
  volumes:
    - name: publisher
      configMap: {name: {{ .root.Values.apiName }}-api-publisher}
  steps:
    - name: publish
      image: registry.access.redhat.com/ubi9/openjdk-21:1.24
      workingDir: /tmp
      computeResources:
        requests: {cpu: 100m, memory: 512Mi}
        limits: {cpu: "1", memory: 1Gi}
      securityContext:
        runAsNonRoot: true
        allowPrivilegeEscalation: false
        capabilities: {drop: [ALL]}
      volumeMounts:
        - {name: publisher, mountPath: /opt/cf-idp, readOnly: true}
      env:
        - {name: APICURIO_REGISTRY_URL, value: {{ .root.Values.schemaRegistry.apiUrl | quote }}}
        - {name: APICURIO_GROUP, value: {{ .root.Values.groupId | quote }}}
        - {name: APICURIO_ARTIFACT, value: {{ .root.Values.apiName | quote }}}
        - {name: REGISTRY_VERSION, value: {{ .version | quote }}}
      script: |
        #!/bin/sh
        set -eu
        spec="$(workspaces.source.path)/specification.yaml"
        test -f "$spec" && test ! -L "$spec" && test -s "$spec"
        test "$(wc -c < "$spec")" -le 1048576
        dir="$(mktemp -d /tmp/cf-idp-publish.XXXXXX)"
        cp /opt/cf-idp/pom.xml "$dir/pom.xml"
        cp "$spec" "$dir/specification.yaml"
        cd "$dir"
        expected="$(sha256sum specification.yaml)"

        for coordinate in "$APICURIO_GROUP" "$APICURIO_ARTIFACT" "$REGISTRY_VERSION"; do
          case "$coordinate" in
            ''|.|..|*[!a-zA-Z0-9._+-]*) echo 'Invalid Registry coordinate' >&2; exit 1 ;;
          esac
        done
        url="${APICURIO_REGISTRY_URL%/}/groups/$APICURIO_GROUP/artifacts/$APICURIO_ARTIFACT/versions/$REGISTRY_VERSION/content"
        registry_status() {
          curl --silent --show-error --connect-timeout 5 --max-time 20 \
            --output published.yaml --write-out '%{http_code}' "$url"
        }
        matches_source() {
          printf '%s  published.yaml\n' "${expected%% *}" | sha256sum --check --status
        }
        case "$(registry_status)" in
          200) matches_source || { echo 'Registry version already contains different bytes' >&2; exit 1; }; exit 0 ;;
          404) ;;
          *) echo 'Unable to establish the current Registry version' >&2; exit 1 ;;
        esac

        # A lost response can leave the exact version published. Read it back
        # before deciding whether the run succeeded or can safely be retried.
        if ! mvn -B -f pom.xml io.apicurio:apicurio-registry-maven-plugin:3.2.5:register; then
          echo 'Registration returned an error. Checking the version before retry.' >&2
        fi
        test "$(registry_status)" = 200 && matches_source || {
          echo 'Registry version could not be verified against the validated source bytes' >&2
          exit 1
        }
{{- end -}}
