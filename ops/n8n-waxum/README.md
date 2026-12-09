# Atualização do Waxum privado no n8n

O workflow [Atualizar Waxum privado no n8n](../../.github/workflows/deploy-private-waxum.yml)
consulta o canal estável (`latest`) do registro privado duas vezes por hora.
A atualização começa após duas leituras sem execuções ativas ou na fila e uma
verificação equivalente depois do piloto. O pacote público tem sua própria publicação.

O comando da VPS confere o SHA-512 do pacote e roda o piloto na imagem do n8n,
em um contêiner sem rede e com dados e credenciais fictícios. Ele testa as
versões anterior e nova do nó principal, a ordem das reservas, o acesso ao
grupo e a ausência de duplicidade após erro de envio. O pacote deve conservar
todos os tipos e versões de nós da instalação anterior. Os fluxos salvos
continuam na versão de nó gravada no n8n, inclusive após o piloto de uma
nova versão interna.

A implantação usa a API de pacotes comunitários para recarregar o Waxum.
Confirma os metadados registrados, o pacote instalado em disco, a disponibilidade
e a identidade do contêiner. Se falhar depois de iniciar a instalação, tenta
reinstalar a versão anterior e valida o retorno. O registro em
`/var/lib/vfx-waxum-release/deployment.json` permite retomar a reversão numa
nova execução se houver interrupção. Uma versão revertida fica bloqueada até
que o registro ofereça outra versão ou um operador revise a causa. Os logs da
execução no GitHub registram o resultado.

## Instalação na VPS

Instale `deploy.py` e `pilot.cjs` em `/usr/local/libexec/vfx-waxum-release/`,
sob controle de root. Crie `/var/lib/vfx-waxum-release` com modo 0700. A
configuração `/etc/vfx/waxum-release.json` tem modo 0600 e usa `n8nUrl`,
`registryUrl`, `n8nKey` e `registryToken`. A chave da API precisa ler
pacotes e execuções e atualizar pacotes comunitários. A credencial do
registro tem acesso de leitura.

Use uma chave SSH dedicada, com `restrict,command="/usr/bin/python3 -I
/usr/local/libexec/vfx-waxum-release/deploy.py"` na mesma linha de
`authorized_keys`. O script aceita os comandos `verify` e `sync`.
Configure o ambiente `waxum-n8n-production` do GitHub para a branch
`main`, com o endereço, a chave SSH dedicada e a chave pública do host
em `WAXUM_DEPLOY_HOST`, `WAXUM_DEPLOY_SSH_KEY` e `WAXUM_DEPLOY_HOST_KEY`.
As credenciais da API e do registro ficam no servidor.

A execução manual padrão, `verify`, roda o piloto e lê a produção. Em modo
`sync`, a instalação só ocorre se houver uma versão estável mais nova.
