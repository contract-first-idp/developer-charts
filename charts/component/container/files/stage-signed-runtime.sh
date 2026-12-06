#!/bin/sh
set -eu
umask 077

# Stage the pinned vendor-signed base before entering the credentialed publisher.
repository=ubi9/openjdk-21-runtime
digest=sha256:d79bcd0b2c52c7f92ca776e715fe210e2fe9eb94713f8dc096cab426903658d5
image="registry.access.redhat.com/$repository"
verification_dir="$(mktemp -d)"
trap 'rm -rf "$verification_dir"' EXIT
mkdir "$verification_dir/registries"

cat > "$verification_dir/registries/runtime.yaml" <<YAML
docker:
  $image:
    lookaside: https://access.redhat.com/webassets/docker/content/sigstore
YAML
cat > "$verification_dir/policy.json" <<JSON
{
  "default": [{"type": "reject"}],
  "transports": {
    "docker": {
      "$image": [{
        "type": "signedBy",
        "keyType": "GPGKeys",
        "keyPath": "/etc/pki/rpm-gpg/RPM-GPG-KEY-redhat-release"
      }]
    }
  }
}
JSON

runtime="$SOURCE_WORKSPACE/image-context/runtime"
mkdir "$runtime"
skopeo --policy "$verification_dir/policy.json" --registries.d "$verification_dir/registries" \
  copy --preserve-digests --retry-times 1 "docker://$image@$digest" "dir:$runtime"
