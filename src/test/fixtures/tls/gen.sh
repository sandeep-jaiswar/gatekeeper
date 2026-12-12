#!/bin/sh
# Regenerates the TEST-ONLY TLS fixtures used by src/test/core-http-enterprise.test.ts: a throwaway CA, a server
# certificate for 127.0.0.1/localhost, and a client certificate whose key is encrypted with the passphrase
# "test-passphrase". The CA key is deleted at the end. These keys protect nothing; never use them elsewhere.
set -e
cd "$(dirname "$0")"
days=36500
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days $days -subj "/CN=gatekeeper test CA" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=localhost"
printf "subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n" > server.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out server.crt -days $days -extfile server.ext
openssl req -newkey rsa:2048 -keyout client.key -passout pass:test-passphrase -out client.csr -subj "/CN=gatekeeper test client"
printf "extendedKeyUsage=clientAuth\n" > client.ext
openssl x509 -req -in client.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out client.crt -days $days -extfile client.ext
rm -f ca.key ca.srl server.csr client.csr server.ext client.ext
