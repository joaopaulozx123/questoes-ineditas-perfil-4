# Questões inéditas Perfil 4 — GitHub Pages + Firebase

Site estático com as **234 questões inéditas**, login Google automático depois do primeiro acesso, acesso restrito a **um único e-mail** e progresso salvo no Firestore.

## Custo: plano Spark, sem cartão

Use somente o plano **Spark (grátis)** do Firebase. **Não ative o Blaze** e não cadastre cartão. Este pacote foi feito para não consumir cota à toa:

- **1 leitura** do documento de progresso quando você entra;
- **nenhum listener em tempo real** (`onSnapshot` não é usado);
- escrita **agrupada com debounce de 2,5 segundos** e só quando algo mudou;
- **cache local** no navegador;
- sem Cloud Storage e sem Cloud Functions;
- um único documento de progresso por usuário.

Limites gratuitos relevantes do Firestore no Spark: **1 GiB armazenado, 50 mil leituras/dia, 20 mil escritas/dia e 20 mil exclusões/dia**. Para um único usuário, sobra muito. Se um dia a cota diária acabar, o Firestore para de responder até a virada do dia — não gera cobrança no Spark.

> Atenção: GitHub Pages publica os arquivos do site. O login trava a interface e o Firestore, mas quem abrir o código-fonte da página consegue ver as questões. Para uso pessoal de estudo, tudo bem; não trate isso como sigilo.

## 1. Criar o projeto no Firebase

1. Acesse <https://console.firebase.google.com> com sua conta Google.
2. Clique em **Adicionar projeto** e crie um projeto, por exemplo `ineditas-perfil4`.
3. Não precisa ativar Google Analytics.
4. Confirme que o plano continua **Spark**. Não faça upgrade para Blaze.

## 2. Ativar login Google

1. No menu do Firebase, abra **Authentication**.
2. Clique em **Começar**.
3. Em **Método de login**, ative **Google**.
4. Escolha seu e-mail de suporte e salve.

## 3. Criar o Firestore

1. Abra **Firestore Database**.
2. Clique em **Criar banco de dados**.
3. Escolha o modo de **produção**.
4. Escolha uma região próxima, por exemplo `southamerica-east1` (São Paulo), se aparecer.
5. Depois de criar, abra a aba **Regras**.
6. Apague o conteúdo e cole o conteúdo de `firestore.rules`.
7. Troque `seu-email@gmail.com` pelo seu e-mail Google.
8. Clique em **Publicar**.

As regras permitem ler/escrever somente em `users/{seu-uid}/progress/main`, somente se o e-mail verificado for o autorizado. Todo o resto fica fechado.

## 4. Registrar o app web e preencher `config.js`

1. Na página inicial do projeto Firebase, clique no ícone **Web** (`</>`).
2. Registre um app, por exemplo `site-ineditas`.
3. **Não** precisa ativar Firebase Hosting; o site ficará no GitHub Pages.
4. Copie os valores de `firebaseConfig` mostrados pelo Firebase.
5. Cole esses valores em `config.js`, substituindo os placeholders.
6. Em `config.js`, troque `ALLOWED_EMAIL` pelo mesmo e-mail usado nas regras.

Os valores de `firebaseConfig` são identificadores públicos do app web. A segurança vem do Authentication + regras do Firestore, não de esconder esses valores.

## 5. Publicar no GitHub Pages

1. Crie um repositório no GitHub, por exemplo `ineditas-perfil4`.
2. Envie **o conteúdo desta pasta** para a raiz do repositório: `index.html`, `app.js`, `config.js`, `questions.js`, `styles.css`, `firestore.rules`, `README.md` e `.nojekyll`.
3. No repositório, abra **Settings → Pages**.
4. Em **Build and deployment**, escolha **Deploy from a branch**.
5. Selecione a branch `main` e a pasta `/ (root)`. Salve.
6. Aguarde o endereço aparecer, algo como `https://SEU-USUARIO.github.io/ineditas-perfil4/`.

## 6. Autorizar o domínio do GitHub Pages no Firebase

Sem este passo, o login Google é bloqueado.

1. Volte ao Firebase → **Authentication → Configurações**.
2. Abra **Domínios autorizados**.
3. Clique em **Adicionar domínio**.
4. Adicione somente o domínio, sem `https://` e sem caminho: `SEU-USUARIO.github.io`.
5. Salve.

Se testar localmente com servidor local, `localhost` normalmente já vem autorizado.

## 7. Primeiro acesso e login automático

1. Abra o endereço do GitHub Pages.
2. Clique em **Entrar com Google** e escolha a conta autorizada.
3. Marque uma alternativa e confira: o progresso é salvo no Firestore depois de uma pausa curta.
4. Feche e abra de novo: a sessão persistente entra automaticamente neste navegador.
5. Se entrar com outro e-mail, o site desloga e mostra que a conta não está autorizada.

O login automático depende do navegador manter a sessão. Se limpar cookies/dados do site, trocar de navegador ou usar aba anônima, precisará entrar de novo.

## Como o progresso é salvo

Documento único:

```text
users/{uid}/progress/main
```

Campos:

- `email`: e-mail autorizado;
- `answers`: mapa por código da questão, com alternativa marcada, se conferiu, se acertou e carimbo de tempo;
- `updatedAt`: última gravação.

Ao entrar, o site lê esse documento uma vez, mescla com o cache local pelo carimbo mais recente de cada questão e só grava de novo se houver mudança.

## Problemas comuns

- **“Domínio não autorizado” / popup fecha:** confira o passo 6. O domínio é só `SEU-USUARIO.github.io`.
- **Entra e sai na hora:** o e-mail logado é diferente de `ALLOWED_EMAIL` em `config.js`.
- **Não salva:** confira se as regras foram publicadas e se o e-mail em `firestore.rules` é exatamente o mesmo de `config.js`.
- **Tela pedindo configuração:** `config.js` ainda tem placeholder.
- **Progresso não aparece em outro aparelho:** entre com o mesmo e-mail e aguarde o salvamento antes de fechar a aba anterior.

## Arquivos

- `index.html` — tela de login e estrutura da página.
- `app.js` — login Google, persistência, renderização e salvamento econômico.
- `config.js` — configuração pública do Firebase e e-mail autorizado.
- `questions.js` — as 234 questões.
- `styles.css` — visual da página.
- `firestore.rules` — regras de segurança para colar no Firebase.
- `.nojekyll` — evita processamento Jekyll no GitHub Pages.
