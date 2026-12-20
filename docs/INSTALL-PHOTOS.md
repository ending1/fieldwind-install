# 사진으로 보는 설치 (처음 쓰는 분)

실제 휴대폰(LG V50, LTE)에서 처음부터 설치하며 찍은 화면입니다. **누를 곳은 굵게** 적었습니다.
걸린 시간: 앱 받기부터 로그인까지 약 15분, 그중 자동 설치는 약 8분이었습니다.

> 미리 알아 둘 것: Claude 유료 구독(Pro 이상)이 필요합니다. 충전기를 꽂고 하세요.
> 회사 자료를 넣기 전에는 [보안 안내 한 장](SECURITY.md)을 팀장님이나 보안 담당자께 보여 드리세요.

## 1. FieldWind 앱 받기

휴대폰 브라우저로 아래 주소를 엽니다. 열자마자 **FieldWind.apk** 를 내려받습니다.

`https://github.com/ending1/fieldwind-install/raw/main/FieldWind.apk`

(주소를 치기 어려우면 도와주는 분께 이 주소를 메신저로 받아 누르세요. 저장소 첫 화면 `github.com/ending1/fieldwind-install` 에서 **FieldWind.apk** 를 누르고 내려받기(⬇) 단추를 눌러도 됩니다.)

**"파일이 위험할 수 있습니다"** 가 나오면 **[계속 다운로드]**. 앱 가게 밖에서 받는 파일이면 늘 나오는 말입니다.

<img src="img/install/01-download-warning.jpg" width="300">

받은 파일을 열면 **"보안상의 이유로 … 설치할 수 없습니다"** 가 나옵니다. **[설정]** 을 누르고, **앱 설치 허용** 을 켠 뒤 뒤로 갑니다.

<img src="img/install/02-edge-blocked.jpg" width="220"> <img src="img/install/03-allow-edge.jpg" width="220">

**"앱 검사 권장됨"**(Google Play 프로텍트)이 나오면 **[앱 검사]** 를 누르세요. Google이 앱을 검사한 뒤 설치를 이어 갑니다. (사진은 [검사 없이 설치]를 누른 경우입니다. 회사 규정에 따라 고르세요.) 그다음 **[설치]**.

<img src="img/install/04-play-protect.jpg" width="220"> <img src="img/install/05-install-fieldwind.jpg" width="300">

## 2. 설치 도우미

FieldWind 앱을 열면 설치 도우미가 나옵니다.

1. **무엇에 쓰실 건가요?**: 처음에는 **받은 문서·엑셀 처리** 가 골라져 있습니다. 문서 요약·답신·엑셀이 목적이면 그대로 두세요(엑셀·워드·PDF 도구까지 같이 설치됩니다). 작은 프로그램을 만들어 보려면 **나만의 작은 도구 만들기**, 개발자는 **개발** 을 고르세요. 나중에 앱 메뉴의 **쓰는 목적** 에서 바꿀 수 있습니다.
2. **[Termux 내려받아 설치]**: 이번에는 FieldWind가 앱을 설치하므로 **FieldWind의 앱 설치 허용** 을 한 번 더 켜고 뒤로 옵니다. Termux 설치 창에서 **[설치]**.

<img src="img/install/07-allow-fieldwind.jpg" width="220"> <img src="img/install/06-setup-termux.jpg" width="220">

3. **[설치 명령 복사하고 Termux 열기]**: "Termux 명령 실행" 권한을 물으면 **[허용]**. 앱이 설치 상황을 보여 주는 데 씁니다.

<img src="img/install/08-copy-command.jpg" width="220">

## 3. Termux에 한 번 붙여 넣기 (직접 하는 일은 이것뿐)

Termux(검은 화면)가 열리고 `$` 표시가 나올 때까지 기다립니다(처음엔 몇십 초). **검은 화면을 길게 누르면** 작은 메뉴가 뜹니다. **[Paste]** 를 누르고, 키보드의 **Enter(↵)** 를 누릅니다.

<img src="img/install/09-termux-paste.jpg" width="220"> <img src="img/install/10-termux-pasted.jpg" width="220">

그 뒤로는 **묻는 것이 없습니다.** 영어와 한글이 흘러가도 정상입니다.

## 4. FieldWind로 돌아와 기다리기

FieldWind 앱으로 돌아오면 **4. 진행 상황** 에 쉬운 말로 보입니다(예: "3/6단계: Claude Code 설치, 68 / 382 MB").
기다리는 동안 **화면이 꺼지거나 다른 앱을 써도 설치는 계속됩니다**(설치 중에는 Termux가 휴대폰이 잠들지 않게 잡아 둡니다). 다만 **Termux를 닫거나**(알림의 Exit) **휴대폰 전원을 끄지는** 마세요.
멈추면 **[다시 하기]** 가 나옵니다. 누르면 멈춘 곳부터 이어서 합니다(다시 붙여 넣지 않아도 됩니다).

<img src="img/install/11-progress.jpg" width="220">

중간에 **사진, 미디어, 파일 액세스** 를 물으면 **[허용]** (휴대폰의 다운로드 폴더 등을 Claude가 쓸 수 있게 합니다. [거부]해도 설치는 계속됩니다).

<img src="img/install/12-storage.jpg" width="220">

## 5. Claude 로그인

설치가 끝나면 앱이 저절로 넘어가고 **Claude 계정** 창이 뜹니다.

1. **[Claude 구독으로 로그인]** → **[브라우저 열기]**
2. 브라우저에서 Claude 계정으로 로그인하고 **[승인]**
3. **인증 코드** 가 나오면 **[코드 복사]**
4. FieldWind로 돌아와 코드 칸을 길게 눌러 붙여 넣고 **[확인]**

<img src="img/install/13-login-start.jpg" width="200"> <img src="img/install/14-claude-approve.jpg" width="200"> <img src="img/install/15-code.jpg" width="200"> <img src="img/install/16-code-pasted.jpg" width="200">

## 6. 끝

고른 목적에 맞는 첫 화면이 나옵니다. 카드(받은 문서 요약, 엑셀 고치기, 양식 채우기 …)를 누르거나, 아래 칸에 하고 싶은 일을 적어 보내면 됩니다.

<img src="img/install/17-first-screen.jpg" width="220">

다음: [처음 쓰는 분을 위한 안내](EASY.md)의 4장부터, 사무용은 [OFFICE.md](OFFICE.md).

## 막히면

- **경고 화면이 무서워요**: "출처를 알 수 없는 앱"·"파일이 위험할 수 있습니다"·"앱 검사 권장됨"은 앱 가게 밖에서 설치하면 늘 나옵니다. FieldWind와 Termux는 공개된 저장소에서 받으며, 설치 스크립트가 내려받은 파일이 올려 둔 것과 똑같은지 하나하나 확인합니다.
- **붙여 넣기 메뉴가 안 나와요**: 검은 화면을 1초쯤 꾹 누르세요.
- **진행 상황이 안 바뀌어요**: 2~3분 기다리면 [다시 하기]가 나옵니다.
- 그래도 안 되면 왼쪽 메뉴의 **상태 점검** 화면을 캡처해 도와줄 사람에게 보내세요.
